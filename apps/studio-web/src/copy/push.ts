// Story 12.6 (EXPERIENCE.md Notifications phase 2; Voice and Tone): what the "Push notifications on this device"
// control says. Each state is said as it is: a browser that can't get push, push not set up on this Studio, and
// notifications blocked are never shown as a button that would do nothing.

export const PUSH_COPY = {
  title: "Push notifications on this device",
  on: "On. This device gets a notification when an agent needs you, even when Studio is closed.",
  off: "Off. Turn it on to get a notification when an agent needs you, even when Studio is closed.",
  unsupported: "This browser can't get push notifications. On an iPhone or iPad, add Studio to your Home Screen and open it from there.",
  /** Story 12.11: iOS gives web push only to Studio opened from the Home Screen. */
  addToHomeScreen:
    "To get push notifications on this iPhone or iPad, add Studio to your Home Screen first: tap Share, then Add to Home Screen, and open Studio from there.",
  notConfigured: "Push notifications aren't set up on this Studio yet.",
  blocked: "Notifications are blocked for Studio in this browser. Allow them in the browser's site settings, then reload.",
  checking: "Checking this device…",
  turnOn: "Turn on push",
  turnOff: "Turn off push",
  unavailable: "Push can't be turned on here.",
  devices: "Your devices",
  thisDevice: "This device",
  remove: "Remove",
  removeLabel: (label: string) => `Remove ${label}`,
  noDevices: "No devices get push from this organization yet.",
  lastSeen: (ago: string) => `Last seen ${ago}`,
  /** The Inbox pop-up's offer, once browser notifications are allowed. */
  offer: "Get a push notification on this device when an agent needs you, even when Studio is closed.",
  offerAllow: "Turn on push",
  offerDecline: "Not now",
} as const;
