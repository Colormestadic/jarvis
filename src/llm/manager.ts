import type {
  LLMProvider,
  LLMMessage,
  LLMOptions,
  LLMResponse,
  LLMStreamEvent,
  LLMErrorCode,
} from './provider.ts';
import { classifyErrorString } from './provider.ts';

export class LLMManager {
  private providers: Map<string, LLMProvider> = new Map();
  private primaryProvider = '';
  private fallbackChain: string[] = [];
  /**
   * Per-category routing map. Keys are caller-defined category names
   * (e.g. 'classifier', 'suggestions', 'extractor'); values are
   * registered provider names. Used by `chatFor` / `streamFor` to send
   * specific internal call sites to lighter/cheaper providers (e.g.
   * Haiku for classifier, Sonnet for main response).
   */
  private routingMap: Record<string, string> = {};
  private static readonly MAX_RETRIES_PER_PROVIDER = 3;
  private static readonly REQUEST_TIMEOUT_MS = 90000; // 90 second timeout for LLM calls
  private static readonly isDebugging = process.env.JARVIS_LOG_LEVEL === 'debug' || process.env.DEBUG_LLM === 'true';

  constructor() {}

  registerProvider(provider: LLMProvider): void {
    this.providers.set(provider.name, provider);

    // Set as primary if it's the first provider
    if (!this.primaryProvider) {
      this.primaryProvider = provider.name;
    }
  }

  setPrimary(name: string): void {
    if (!this.providers.has(name)) {
      throw new Error(`Provider '${name}' not registered`);
    }
    this.primaryProvider = name;
  }

  setFallbackChain(names: string[]): void {
    for (const name of names) {
      if (!this.providers.has(name)) {
        throw new Error(`Provider '${name}' not registered`);
      }
    }
    this.fallbackChain = names;
  }

  getProvider(name: string): LLMProvider | undefined {
    return this.providers.get(name);
  }

  getPrimary(): string {
    return this.primaryProvider;
  }

  getFallbackChain(): string[] {
    return [...this.fallbackChain];
  }

  getProviderNames(): string[] {
    return [...this.providers.keys()];
  }

  private getProviderSequence(primaryOverride?: string | null): string[] {
    const primary = primaryOverride && this.providers.has(primaryOverride) ? primaryOverride : this.primaryProvider;
    return [primary, ...this.fallbackChain.filter((name) => name !== primary)];
  }

  /**
   * Configure the per-category routing map. All target providers must be
   * registered before calling this; throws otherwise so misconfiguration
   * surfaces at boot rather than mid-request.
   */
  setRoutingMap(map: Record<string, string>): void {
    for (const [category, providerName] of Object.entries(map)) {
      if (!this.providers.has(providerName)) {
        throw new Error(
          `Routing target '${providerName}' for category '${category}' not registered`
        );
      }
    }
    this.routingMap = { ...map };
  }

  getRoutingMap(): Record<string, string> {
    return { ...this.routingMap };
  }

  private formatFailure(providerName: string, errors: string[]): string {
    return `Provider '${providerName}' failed after ${LLMManager.MAX_RETRIES_PER_PROVIDER} attempts:\n${errors.map((error) => `  ${error}`).join('\n')}`;
  }

  /**
   * Atomically replace all providers. Safe for in-flight requests because
   * JS is single-threaded and the map assignment is atomic.
   */
  replaceProviders(providers: LLMProvider[], primary: string, fallback: string[]): void {
    const newMap = new Map<string, LLMProvider>();
    for (const p of providers) {
      newMap.set(p.name, p);
    }
    this.providers = newMap;
    this.primaryProvider = newMap.has(primary) ? primary : (providers[0]?.name ?? '');
    this.fallbackChain = fallback.filter(n => newMap.has(n));
  }

  /**
   * Add request timeout wrapper for network resilience
   */
  private async withTimeout<T>(promise: Promise<T>, provider: string): Promise<T> {
    return Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error(`LLM request to ${provider} timed out after ${LLMManager.REQUEST_TIMEOUT_MS}ms`)),
          LLMManager.REQUEST_TIMEOUT_MS
        )
      )
    ]);
  }

  /**
   * Classify error for better retry logic
   */
  private shouldRetry(error: unknown): boolean {
    if (!(error instanceof Error)) return false;

    const msg = error.message.toLowerCase();
    // Retry on network/timeout errors, not on auth/validation errors
    return msg.includes('timeout') ||
      msg.includes('econnrefused') ||
      msg.includes('enotfound') ||
      msg.includes('network') ||
      msg.includes('temporarily unavailable') ||
      msg.includes('429') ||  // rate limit
      msg.includes('503');    // service unavailable
  }

  /**
   * Run a chat call against a custom provider sequence. The first
   * provider in the sequence is tried first (with retries); subsequent
   * entries act as fallbacks. Shared by `chat`, `chatWithOverride`, and
   * `chatFor` so retry/timeout semantics are identical everywhere.
   */
  private async chatViaProviderSequence(
    sequence: string[],
    messages: LLMMessage[],
    options?: LLMOptions
  ): Promise<LLMResponse> {
    const failures: string[] = [];

    for (const providerName of sequence) {
      const provider = this.providers.get(providerName);
      if (!provider) {
        failures.push(`Provider '${providerName}' not registered`);
        continue;
      }

      const errors: string[] = [];
      for (let attempt = 1; attempt <= LLMManager.MAX_RETRIES_PER_PROVIDER; attempt++) {
        try {
          const result = await this.withTimeout(provider.chat(messages, options), providerName);
          if (LLMManager.isDebugging && attempt > 1) {
            console.log(`[DEBUG] LLM ${providerName} succeeded on retry attempt ${attempt}`);
          }
          return result;
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          errors.push(`attempt ${attempt}: ${errorMsg}`);

          const shouldRetry = this.shouldRetry(err);
          console.error(
            `[LLM] Provider ${providerName} failed (attempt ${attempt}/${LLMManager.MAX_RETRIES_PER_PROVIDER})${!shouldRetry ? ' [no retry]' : ''}: ${errorMsg}`
          );

          if (!shouldRetry) break;
        }
      }

      failures.push(this.formatFailure(providerName, errors));
    }

    throw new Error(failures.join('\n\n'));
  }

  /**
   * Stream a chat call against a custom provider sequence. Mirrors
   * `chatViaProviderSequence` for streaming semantics.
   */
  private async *streamViaProviderSequence(
    sequence: string[],
    messages: LLMMessage[],
    options?: LLMOptions
  ): AsyncIterable<LLMStreamEvent> {
    const failures: string[] = [];
    let lastErrorCode: LLMErrorCode | undefined;

    for (const providerName of sequence) {
      const provider = this.providers.get(providerName);
      if (!provider) {
        failures.push(`Provider '${providerName}' not registered`);
        continue;
      }

      const errors: string[] = [];
      for (let attempt = 1; attempt <= LLMManager.MAX_RETRIES_PER_PROVIDER; attempt++) {
        let emittedContent = false;
        try {
          let hasError = false;
          for await (const event of provider.stream(messages, options)) {
            if (event.type === 'error') {
              hasError = true;
              errors.push(`attempt ${attempt}: ${event.error}`);
              lastErrorCode = event.code ?? classifyErrorString(event.error);
              console.error(
                `[LLM] Provider ${providerName} stream error (attempt ${attempt}/${LLMManager.MAX_RETRIES_PER_PROVIDER}): ${event.error}`
              );
              if (emittedContent) {
                yield {
                  type: 'error',
                  error: this.formatFailure(providerName, errors),
                  code: lastErrorCode,
                };
                return;
              }
              break;
            }
            if (event.type === 'text' || event.type === 'tool_call') {
              emittedContent = true;
            }
            yield event;
          }

          if (!hasError) {
            return;
          }
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          errors.push(`attempt ${attempt}: ${errorMsg}`);
          lastErrorCode = classifyErrorString(errorMsg);

          const shouldRetry = this.shouldRetry(err);
          console.error(
            `[LLM] Provider ${providerName} stream failed (attempt ${attempt}/${LLMManager.MAX_RETRIES_PER_PROVIDER})${!shouldRetry ? ' [no retry]' : ''}: ${errorMsg}`
          );

          if (emittedContent) {
            yield {
              type: 'error',
              error: this.formatFailure(providerName, errors),
              code: lastErrorCode,
            };
            return;
          }

          if (!shouldRetry) break;
        }
      }

      failures.push(this.formatFailure(providerName, errors));
    }

    const aggregated = failures.join('\n\n');
    yield {
      type: 'error',
      error: aggregated,
      code: lastErrorCode ?? classifyErrorString(aggregated),
    };
  }

  /**
   * Build a sequence for a routed category: target first, followed by
   * the normal fallback chain (with the target removed so it doesn't
   * appear twice). This means a routed call still benefits from
   * fallback if the dedicated provider is down.
   */
  private getRoutedSequence(category: string): string[] | null {
    const target = this.routingMap[category];
    if (!target || !this.providers.has(target)) return null;
    const tail = [this.primaryProvider, ...this.fallbackChain].filter(
      (name) => name !== target && this.providers.has(name)
    );
    // Dedupe while preserving order
    const seen = new Set<string>();
    const out: string[] = [];
    for (const n of [target, ...tail]) {
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  }

  /**
   * Temporarily override the primary provider for a single call.
   * Used for per-message LLM selection from chat dashboard.
   */
  async chatWithOverride(
    messages: LLMMessage[],
    overridePrimary: string | null,
    options?: LLMOptions
  ): Promise<LLMResponse> {
    return this.chatViaProviderSequence(
      this.getProviderSequence(overridePrimary),
      messages,
      options
    );
  }

  async chat(messages: LLMMessage[], options?: LLMOptions): Promise<LLMResponse> {
    return this.chatViaProviderSequence(this.getProviderSequence(), messages, options);
  }

  /**
   * Route a chat call to the provider configured for `category` in the
   * routing map. Falls back to the normal `chat()` flow if the category
   * has no entry. The category-routed call still uses the standard
   * fallback chain (with the target removed) for resilience.
   */
  async chatFor(
    category: string,
    messages: LLMMessage[],
    options?: LLMOptions
  ): Promise<LLMResponse> {
    const sequence = this.getRoutedSequence(category);
    if (!sequence) return this.chat(messages, options);
    return this.chatViaProviderSequence(sequence, messages, options);
  }

  stream(messages: LLMMessage[], options?: LLMOptions): AsyncIterable<LLMStreamEvent> {
    return this.streamViaProviderSequence(this.getProviderSequence(), messages, options);
  }

  /**
   * Streaming counterpart to `chatFor`.
   */
  streamFor(
    category: string,
    messages: LLMMessage[],
    options?: LLMOptions
  ): AsyncIterable<LLMStreamEvent> {
    const sequence = this.getRoutedSequence(category);
    if (!sequence) return this.stream(messages, options);
    return this.streamViaProviderSequence(sequence, messages, options);
  }
}
