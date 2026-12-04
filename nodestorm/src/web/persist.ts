import { get, set } from "idb-keyval";
import type { SavedMap } from "./store.ts";

const KEY = "nodestorm:map:v1";

export const loadLocal = () => get<SavedMap>(KEY);
export const saveLocal = (map: SavedMap) => set(KEY, map);
