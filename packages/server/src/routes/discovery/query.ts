const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const dateOf = (value: unknown) => (typeof value === 'string' && DATE.test(value) ? value : undefined);

export const ratingOf = (value: unknown, fallback: number) => {
  const rating = typeof value === 'string' && value.trim() ? Number(value) : fallback;
  return rating >= 0 && rating <= 10 ? rating : fallback;
};

const REGION = /^[A-Z]{2}$/;

export const regionOf = (value: unknown) => {
  const code = typeof value === 'string' ? value.toUpperCase() : '';
  return REGION.test(code) ? code : undefined;
};

export const providersOf = (value: unknown) =>
  typeof value === 'string' ? value.split(',').flatMap((id) => (/^\d+$/.test(id) ? [id] : [])) : [];
