// Chrome's locks where Node (before 24.5) or jsdom has none: one after the other for each name, and no more than that.
const last = new Map<string, Promise<unknown>>();
if (!(navigator as { locks?: unknown }).locks) {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request(name: string, go: () => Promise<unknown>) {
        const mine = (last.get(name) ?? Promise.resolve()).then(go, go);
        last.set(name, mine);
        return mine;
      },
    },
  });
}
