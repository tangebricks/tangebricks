// public-api-keys: keys with which other programs use a workspace.
import type { ScreenGroup } from "../frame/app.ts";
import { apiKeys } from "./keys.ts";

export const group: ScreenGroup = {
  screens: [apiKeys],
  links: [{ screen: "api-keys", label: "API keys", about: "Let another program work in a workspace, and stop it again." }],
};
