export interface PointerSession {
  id: number;
  pointerId: number;
}

export type PointerStart = Pick<PointerEvent, "pointerId" | "clientX" | "clientY" | "preventDefault">;
export type PointerEnd = PointerEvent | KeyboardEvent;
export type TrackPointer = (
  start: PointerStart,
  move: (event: PointerEvent) => void,
  end?: (event: PointerEnd, canceled: boolean) => void,
  begin?: () => void,
) => void;

export interface PointerEnvironment {
  target: Pick<Window, "addEventListener" | "removeEventListener">;
  requestFrame: typeof requestAnimationFrame;
  cancelFrame: typeof cancelAnimationFrame;
  cancelEvent: () => KeyboardEvent;
}

/** One owner for every canvas drag. Replacement finishes the old owner before initializing the next. */
export class PointerTracker {
  private sequence = 0;
  private active?: { session: PointerSession; cancel: () => void };

  constructor(
    private readonly changed: (session: PointerSession | null) => void,
    private readonly environment: () => PointerEnvironment = () => ({
      target: window,
      requestFrame: callback => requestAnimationFrame(callback),
      cancelFrame: id => cancelAnimationFrame(id),
      cancelEvent: () => new KeyboardEvent("keydown", { key: "Escape" }),
    }),
  ) {}

  cancel(): void { this.active?.cancel(); }

  readonly track: TrackPointer = (start, onMove, onEnd, onStart) => {
    start.preventDefault();
    this.cancel();
    const env = this.environment();
    const session = { id: ++this.sequence, pointerId: start.pointerId };
    let pending: PointerEvent | undefined;
    let frame = 0;
    let finished = false;
    let lastX = start.clientX, lastY = start.clientY;
    const paint = () => {
      frame = 0;
      if (finished || !pending || this.active?.session !== session) return;
      const event = pending;
      pending = undefined;
      lastX = event.clientX; lastY = event.clientY;
      onMove(event);
    };
    const move = (event: PointerEvent) => {
      if (finished || event.pointerId !== session.pointerId) return;
      pending = event;
      if (!frame) frame = env.requestFrame(paint);
    };
    const finish = (event: PointerEnd, canceled: boolean) => {
      if (finished || ("pointerId" in event && event.pointerId !== session.pointerId)) return;
      env.cancelFrame(frame);
      if (!canceled && "clientX" in event && (pending || event.clientX !== lastX || event.clientY !== lastY)) {
        pending = event;
        paint();
      }
      finished = true;
      pending = undefined;
      env.target.removeEventListener("pointermove", move);
      env.target.removeEventListener("pointerup", up);
      env.target.removeEventListener("pointercancel", cancel);
      env.target.removeEventListener("keydown", key, true);
      env.target.removeEventListener("blur", blur);
      if (this.active?.session === session) {
        this.active = undefined;
        this.changed(null);
      }
      onEnd?.(event, canceled);
    };
    const up = (event: PointerEvent) => finish(event, false);
    const cancel = (event: PointerEvent) => finish(event, true);
    const blur = () => finish(env.cancelEvent(), true);
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(event, true);
    };
    this.active = { session, cancel: blur };
    env.target.addEventListener("pointermove", move);
    env.target.addEventListener("pointerup", up);
    env.target.addEventListener("pointercancel", cancel);
    env.target.addEventListener("keydown", key, true);
    env.target.addEventListener("blur", blur);
    this.changed(session);
    onStart?.();
  };
}
