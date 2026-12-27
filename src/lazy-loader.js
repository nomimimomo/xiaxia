// The caller supplies an importer with explicit, auditable module paths.
export function createLazyLoader({ importer, getChatEpoch = () => 0 }) {
  const loaded = new Map();
  const inFlight = new Map();

  async function load(specifier, { requireSameChat = true, requestSeq, getCurrentSeq } = {}) {
    const epoch = requireSameChat && getChatEpoch();
    let mod;
    try {
      if (loaded.has(specifier)) {
        mod = await loaded.get(specifier);
      } else {
        let flight = inFlight.get(specifier);
        if (!flight) {
          flight = Promise.resolve().then(() => importer(specifier)).then(value => {
            // clear() may have detached this request and started another one.
            if (inFlight.get(specifier) === flight) loaded.set(specifier, value);
            return value;
          }).finally(() => {
            if (inFlight.get(specifier) === flight) inFlight.delete(specifier);
          });
          inFlight.set(specifier, flight);
        }
        mod = await flight;
      }
    } catch (error) {
      return { ok: false, stale: false, reason: "LOAD_FAILED", error };
    }
    const stale = (requireSameChat && epoch !== getChatEpoch()) ||
      (requestSeq !== undefined && requestSeq !== getCurrentSeq?.());
    return { ok: true, stale, mod: stale ? null : mod };
  }

  function clear(specifier) {
    for (const cache of [loaded, inFlight]) {
      if (specifier === undefined) cache.clear();
      else cache.delete(specifier);
    }
  }

  return {
    load, clear,
    isLoaded: specifier => loaded.has(specifier),
    stats: () => ({ loadedCount: loaded.size, inFlightCount: inFlight.size }),
  };
}
