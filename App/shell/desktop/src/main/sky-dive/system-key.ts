// Normalize aliases when comparing action identities. Keep the original key for delivery.
export function keyIdentity(key: string) {
  const parts = key.toLowerCase().replace(/\s+/gu, "").split("+").map(part => {
    switch (part) {
      case "command": return "cmd";
      case "control": return "ctrl";
      case "option": return "alt";
      case "return": return "enter";
      case "spacebar": return "space";
      default: return part;
    }
  });
  const value = parts.pop()!;
  return [...parts.sort(), value].join("+");
}
