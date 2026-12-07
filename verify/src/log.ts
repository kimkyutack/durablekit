/**
 * One structured JSON line per event. Only primitive values chosen by this Worker's code are
 * logged: never request URLs or queries, headers, tickets, resume tokens, `dk:hello` payloads
 * or participant data.
 */
export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export function log(version: string, fields: LogFields): void {
  // eslint-disable-next-line no-console -- the structured log line is this Worker's output channel
  console.log(JSON.stringify({ ...fields, version, t: Date.now() }));
}
