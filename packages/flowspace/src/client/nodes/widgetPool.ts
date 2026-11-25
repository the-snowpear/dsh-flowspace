/** At most fourteen active widget shells (twenty-eight sandbox frames). */
export class WidgetPool {
  private active = new Map<string, number>();
  private order = 0;
  private listeners = new Set<() => void>();
  constructor(readonly limit = 14) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  has = (id: string) => this.active.has(id);
  get size() { return this.active.size; }
  claim(id: string): void {
    if (this.active.has(id)) { this.active.set(id, ++this.order); return; }
    if (this.active.size >= this.limit) {
      let victim = "", oldest = Infinity;
      for (const [key, at] of this.active) if (at < oldest) { victim = key; oldest = at; }
      this.active.delete(victim);
    }
    this.active.set(id, ++this.order);
    this.listeners.forEach(listener => listener());
  }
  release(id: string): void { if (this.active.delete(id)) this.listeners.forEach(listener => listener()); }
}
export const widgetPool = new WidgetPool(14);
