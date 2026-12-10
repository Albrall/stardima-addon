// Small dependency-free scheduling helpers shared by the Worker and Node server.
async function withTimeout(promise, ms, fallback) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve(fallback), Math.max(0, ms)); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  }));
  return results;
}
class LruCache extends Map {
  constructor(limit = 500) {
    super();
    this.limit = Math.max(1, Math.floor(Number(limit) || 1));
  }
  get(key) {
    if (!super.has(key)) return undefined;
    const value = super.get(key);
    // Map iteration order is oldest -> newest. A read makes this the newest entry.
    super.delete(key);
    super.set(key, value);
    return value;
  }
  set(key, value) {
    if (super.has(key)) {
      // Updating an existing key is also recent use.
      super.delete(key);
    } else if (super.size >= this.limit) {
      const oldest = super.keys().next().value;
      if (oldest !== undefined) super.delete(oldest);
    }
    super.set(key, value);
    return this;
  }
}
module.exports = { withTimeout, mapLimit, LruCache };
