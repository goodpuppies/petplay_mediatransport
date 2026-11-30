/**
 * Hot swapping for the page's swappable modules (the 2D controller), the way the XR shell swaps
 * its presenter: each is built to `dist/<name>.js`, the gateway serves it with a build stamp at
 * `/build/<name>.js`, and the page polls the stamp. A new build is created from the outgoing
 * instance's snapshot; one that throws while being created is dropped and the previous build
 * carries on. Everything else on the page reloads the page instead (`watchPageBuild`).
 */
async function stamp(name: string): Promise<string> {
  const response = await fetch(`/build/${name}.js`, { cache: "no-store" });
  if (!response.ok) throw Error(`${name} build stamp: ${response.status}`);
  return (await response.text()).trim();
}

type Instance<S> = { snapshot(): S; close(): void };

export type HotModule<I> = { readonly current: I; stop(): void };

/**
 * Loads `dist/<name>.js`, creates an instance with `create`, and swaps it for each new build.
 * `onSwap` reports each swap or failure (status line, DevTools).
 */
export async function hotModule<M, S, I extends Instance<S>>(
  name: string,
  create: (module: M, previous?: S) => I,
  onSwap: (line: string) => void = console.info,
): Promise<HotModule<I>> {
  const load = async (build: string) =>
    await import(
      /* webpackIgnore: true */ new URL(`/${name}.js?build=${encodeURIComponent(build)}`, location.href)
        .href
    ) as M;
  let build = await stamp(name);
  let module = await load(build);
  let current = create(module);
  let busy = false;
  const poll = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const next = await stamp(name);
      if (next === build) return;
      build = next;
      const candidate = await load(next);
      const snapshot = current.snapshot();
      current.close();
      try {
        current = create(candidate, snapshot);
        module = candidate;
        onSwap(`${name} swapped to build ${next}`);
      } catch (error) {
        current = create(module, snapshot);
        onSwap(`${name} build ${next} failed, kept the previous one: ${error}`);
      }
    } catch (error) {
      onSwap(`${name} swap: ${error}`);
    } finally {
      busy = false;
    }
  }, 1000);
  return {
    get current() {
      return current;
    },
    stop() {
      clearInterval(poll);
      current.close();
    },
  };
}

/**
 * Reloads the page when its own script (`dist/<name>.js`) is rebuilt, once `idle()` says nothing
 * would be lost (not during a WebXR session; it reloads after the session ends instead).
 */
export async function watchPageBuild(name: string, idle: () => boolean): Promise<() => void> {
  const loaded = await stamp(name).catch(() => null);
  let pending = false;
  const poll = setInterval(async () => {
    if (!pending) pending = loaded != null && await stamp(name).catch(() => loaded) !== loaded;
    if (pending && idle()) location.reload();
  }, 1000);
  return () => clearInterval(poll);
}
