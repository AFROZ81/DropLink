export type DroppyPreset =
  | "welcome"
  | "waiting"
  | "approval"
  | "connecting"
  | "connected"
  | "sending"
  | "receiving"
  | "finalizing"
  | "completed"
  | "cancelled"
  | "concerned"
  | "offline"
  | "neutral";

export type DroppyExpression = "bright" | "curious" | "attentive" | "focused" | "concerned" | "celebrating" | "neutral";
export type DroppyPose = "rest" | "welcome" | "wave" | "wait" | "present" | "connect" | "send" | "receive" | "finalize" | "settle";
export type DroppyAccessory = "parcel" | "clock" | "file" | "message" | "links" | "check" | "warning" | "celebration";

export interface DroppyPresentation {
  readonly expression: DroppyExpression;
  readonly pose: DroppyPose;
  readonly accessories: readonly DroppyAccessory[];
  readonly motion: "entrance" | "wave" | "float" | "connect" | "send" | "receive" | "finalize" | "celebrate" | "concern" | "still";
}

/** Presentation-only mappings; these names are not application lifecycle states. */
export const droppyPresentations: Readonly<Record<DroppyPreset, DroppyPresentation>> = {
  welcome: { expression: "bright", pose: "welcome", accessories: [], motion: "still" },
  waiting: { expression: "curious", pose: "wait", accessories: ["clock"], motion: "float" },
  approval: { expression: "attentive", pose: "present", accessories: ["message"], motion: "entrance" },
  connecting: { expression: "focused", pose: "connect", accessories: ["links"], motion: "connect" },
  connected: { expression: "bright", pose: "settle", accessories: ["links"], motion: "celebrate" },
  sending: { expression: "focused", pose: "send", accessories: ["parcel", "file"], motion: "send" },
  receiving: { expression: "attentive", pose: "receive", accessories: ["parcel", "file"], motion: "receive" },
  finalizing: { expression: "focused", pose: "finalize", accessories: ["file"], motion: "finalize" },
  completed: { expression: "celebrating", pose: "settle", accessories: ["check", "celebration"], motion: "celebrate" },
  cancelled: { expression: "neutral", pose: "settle", accessories: [], motion: "still" },
  concerned: { expression: "concerned", pose: "settle", accessories: ["warning"], motion: "concern" },
  offline: { expression: "concerned", pose: "wait", accessories: ["warning"], motion: "concern" },
  neutral: { expression: "neutral", pose: "rest", accessories: [], motion: "still" },
};

export const droppyPresetNames = Object.freeze(Object.keys(droppyPresentations) as DroppyPreset[]);
