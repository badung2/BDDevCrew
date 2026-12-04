export const agyTurnId = (ordinal: number) => `agy-turn-${ordinal}`;
export const isAgyTurnId = (id?: string) => id !== undefined && /^agy-turn-(?:0|[1-9]\d*)$/.test(id);
