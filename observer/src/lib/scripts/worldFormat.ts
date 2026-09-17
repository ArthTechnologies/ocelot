// The 26.1 world format cannot be read directly by pre-26 Minecraft.
export function crossesWorldFormatBoundary(current: string, target: string): boolean {
  const parse = (value: string): number | null => {
    const match = /^(\d+)\.\d+(?:\.\d+)?(?:-(?:pre|rc)\d+)?$/.exec(value);
    return match ? Number(match[1]) : null;
  };
  const from = parse(current);
  const to = parse(target);
  return from !== null && to !== null && from >= 26 && to < 26;
}
