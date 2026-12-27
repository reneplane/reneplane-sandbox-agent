export function migrate(
  connectionString: string | undefined,
  options?: { log?: (line: string) => void; only?: string[] },
): Promise<string[]>;
