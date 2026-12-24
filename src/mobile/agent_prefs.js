// The Agent's widget opt-in for small models (AGENT_WIDGETS_SETTING), kept in localStorage.
// Off by default; storage that is missing or blocked reads as off and never throws.
import { AGENT_WIDGETS_SETTING } from "../mobile_models.js";

const defaultStorage = () => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

export function readAgentWidgetsPref(storage = defaultStorage()) {
  try {
    return storage?.getItem(AGENT_WIDGETS_SETTING.key) === "1";
  } catch {
    return AGENT_WIDGETS_SETTING.default;
  }
}

export function writeAgentWidgetsPref(on, storage = defaultStorage()) {
  try {
    if (on) storage?.setItem(AGENT_WIDGETS_SETTING.key, "1");
    else storage?.removeItem(AGENT_WIDGETS_SETTING.key);
  } catch {
    /* not remembered */
  }
  return on === true;
}
