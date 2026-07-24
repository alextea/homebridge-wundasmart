import type { API, Logging } from 'homebridge';

/**
 * Runs a hub write, translating any failure into a HapStatusError so
 * Homebridge/HomeKit shows "not responding" instead of an unhandled
 * rejection. Mirrors platform.refresh()'s fail-soft convention for reads:
 * log via `warn`, never let the raw error escape to Homebridge.
 */
export async function runHubWrite<T>(api: API, log: Logging, label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`${label} failed: ${message}`);

    const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new api.hap.HapStatusError(
      isTimeout ? api.hap.HAPStatus.OPERATION_TIMED_OUT : api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  }
}
