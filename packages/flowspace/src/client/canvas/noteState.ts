/**
 * Which note is being written in, and what recent writes became on this canvas. It lives outside the cards:
 * they unmount when they leave the viewport, and shortcuts, menus and new cards open the editor too.
 */
import { useSyncExternalStore } from "react";
import type { NoteMerge } from "./noteCardModel.ts";

let editing: string | undefined;
const merges = new Map<string, NoteMerge>();
const listeners = new Set<() => void>();

const notify = () => { for (const listener of listeners) listener(); };

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Opens the editor of one note; without an id, closes whichever is open. */
export function editNote(id?: string): void {
  editing = id;
  notify();
}

export const isEditingNote = (id: string): boolean => editing === id;

export const useNoteEditing = (id: string): boolean => useSyncExternalStore(subscribe, () => editing === id);

export function recordNoteMerges(latest: ReadonlyMap<string, NoteMerge>): void {
  if (!latest.size) return;
  for (const [id, merge] of latest) merges.set(id, merge);
  notify();
}

export function forgetNoteMerge(id: string): void {
  if (merges.delete(id)) notify();
}

export const useNoteMerge = (id: string): NoteMerge | undefined => useSyncExternalStore(subscribe, () => merges.get(id));
