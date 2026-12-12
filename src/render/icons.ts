// OpenUI's Icon names are lucide-style kebab-case names. Notion blocks and rich text carry
// emoji, so common names map to an emoji; anything else falls back to a neutral dot.
const EMOJI: Record<string, string> = {
  check: "✅", "check-circle": "✅", "circle-check": "✅", x: "❌", "x-circle": "❌", "circle-x": "❌",
  alert: "⚠️", "alert-triangle": "⚠️", "triangle-alert": "⚠️", "alert-circle": "❗", "circle-alert": "❗",
  info: "ℹ️", "help-circle": "❓", "circle-help": "❓", star: "⭐", heart: "❤️", "thumbs-up": "👍",
  "thumbs-down": "👎", user: "👤", users: "👥", "user-plus": "🧑‍💼", mail: "✉️", phone: "📞",
  calendar: "📅", "calendar-days": "📅", clock: "🕒", timer: "⏱️", home: "🏠", house: "🏠",
  settings: "⚙️", cog: "⚙️", search: "🔍", bell: "🔔", lock: "🔒", unlock: "🔓", key: "🔑",
  "shield": "🛡️", "shield-check": "🛡️", globe: "🌐", "map-pin": "📍", map: "🗺️", plane: "✈️",
  car: "🚗", truck: "🚚", rocket: "🚀", zap: "⚡", flame: "🔥", sun: "☀️", moon: "🌙", cloud: "☁️",
  "cloud-rain": "🌧️", snowflake: "❄️", umbrella: "☂️", "dollar-sign": "💲", "credit-card": "💳",
  wallet: "👛", "shopping-cart": "🛒", "shopping-bag": "🛍️", package: "📦", gift: "🎁", tag: "🏷️",
  "trending-up": "📈", "trending-down": "📉", "bar-chart": "📊", "bar-chart-2": "📊", "chart-bar": "📊",
  "pie-chart": "🥧", "chart-pie": "🥧", activity: "📈", target: "🎯", award: "🏆", trophy: "🏆",
  book: "📖", "book-open": "📖", file: "📄", "file-text": "📄", folder: "📁", clipboard: "📋",
  "clipboard-list": "📋", "list-checks": "☑️", edit: "✏️", pencil: "✏️", "pen": "🖊️", trash: "🗑️",
  "trash-2": "🗑️", download: "⬇️", upload: "⬆️", link: "🔗", "external-link": "🔗", image: "🖼️",
  camera: "📷", video: "🎬", music: "🎵", mic: "🎤", "message-circle": "💬", "message-square": "💬",
  send: "📨", share: "📤", bookmark: "🔖", flag: "🚩", lightbulb: "💡", brain: "🧠", code: "💻",
  terminal: "⌨️", database: "🗄️", server: "🖥️", cpu: "🧮", wifi: "📶", battery: "🔋", smartphone: "📱",
  laptop: "💻", monitor: "🖥️", coffee: "☕", utensils: "🍽️", pizza: "🍕", apple: "🍎", leaf: "🍃",
  "tree-pine": "🌲", mountain: "⛰️", waves: "🌊", building: "🏢", "building-2": "🏢", briefcase: "💼",
  "graduation-cap": "🎓", school: "🏫", hospital: "🏥", stethoscope: "🩺", pill: "💊", dumbbell: "🏋️",
  bike: "🚲", "arrow-right": "➡️", "arrow-left": "⬅️", "arrow-up": "⬆️", "arrow-down": "⬇️",
  plus: "➕", minus: "➖", refresh: "🔄", "refresh-cw": "🔄", "rotate-ccw": "↩️", play: "▶️", pause: "⏸️",
  sparkles: "✨", sparkle: "✨", wand: "🪄", "wand-2": "🪄", eye: "👁️", "eye-off": "🙈", smile: "😊",
  frown: "☹️", handshake: "🤝", "party-popper": "🎉", hourglass: "⏳", "list": "📋", layers: "🗂️",
  "git-branch": "🌿", github: "🐙", bot: "🤖", newspaper: "📰", ticket: "🎫", hotel: "🏨", bed: "🛏️",
  ship: "🚢", train: "🚆", bus: "🚌", fuel: "⛽", "piggy-bank": "🐷", banknote: "💵", receipt: "🧾",
  percent: "％", hash: "#️⃣", thermometer: "🌡️", droplet: "💧", wind: "💨",
};

export function emojiFor(name: unknown, fallback = "•"): string {
  const n = String(name ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!n) return fallback;
  if (EMOJI[n]) return EMOJI[n];
  // "circle-check-big" → "circle-check", "mail-open" → "mail"
  const parts = n.split("-");
  for (let i = parts.length - 1; i > 0; i--) {
    const k = parts.slice(0, i).join("-");
    if (EMOJI[k]) return EMOJI[k];
  }
  for (const p of parts) if (EMOJI[p]) return EMOJI[p];
  // An emoji passed as the name is used as is
  if (/\p{Extended_Pictographic}/u.test(n)) return n;
  return fallback;
}
