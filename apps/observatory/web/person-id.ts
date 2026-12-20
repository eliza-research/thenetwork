/** A person id is a canonical UUID; a 36-character member id of hex and hyphens is not one. */
export const isPersonId = (value: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
