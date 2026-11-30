const STORAGE_KEY = "lead-form:campaign";

const readStoredCampaign = (): string | null => {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
};

const storeCampaign = (campaign: string): void => {
  try {
    localStorage.setItem(STORAGE_KEY, campaign);
  } catch {
    // Storage can be unavailable (private mode, blocked cookies). Attribution is best-effort.
  }
};

/**
 * Resolves the marketing campaign for this visit.
 * A `?campaign=` URL value wins, then `?utm_campaign=` (what ad platforms actually
 * send — reading only `campaign` is why the CRM showed "default" for paid leads),
 * then the remembered one, then "default".
 */
export const resolveCampaign = (fromUrl: string | null, utmCampaign?: string | null): string => {
  const value = fromUrl || utmCampaign;
  if (value) {
    storeCampaign(value);
    return value;
  }
  return readStoredCampaign() || "default";
};
