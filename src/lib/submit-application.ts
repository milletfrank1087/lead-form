export type ApplicationPayload = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  city: string;
  state: string;
  employed: string;
  creditScore: string;
  /** true when the applicant ticked the credit-step box (the wizard cannot continue without it). */
  creditConsent?: boolean;
  message: string;
  referralCode: string;
  contactPref: string;
  /** "@username", only when contactPref is "telegram". */
  telegramHandle?: string;
  campaign: string;
};

import { QUALIFIED_BANDS } from "./wizard/options";

type TrackingGlobal = {
  generateEventId: (eventName: string) => string;
  getFullTrackingPayload: (eventId?: string) => Record<string, unknown>;
  setUserEmail: (email: string) => Promise<string | null>;
  fireFormStartedOnce: () => string | null;
  trackLeadBrowser: (
    leadMeta?: { creditScore?: string; employed?: string },
    eventId?: string,
  ) => string;
  trackQualifiedLeadBrowser: (eventId?: string) => string;
  trackFormEvent: (
    eventType: string,
    details?: string | null,
    extra?: Record<string, unknown> | null,
  ) => void;
};

type FunnelMonitorGlobal = {
  stage: (name: string) => void;
  attempt: (result: string, ms?: number, extra?: Record<string, unknown>) => void;
  getStage: () => string;
  getElapsedMs: () => number;
};

declare global {
  interface Window {
    Tracking?: TrackingGlobal;
    FunnelMonitor?: FunnelMonitorGlobal;
  }
}

export async function submitApplication(payload: ApplicationPayload): Promise<void> {
  const startedAt = Date.now();
  const leadEventId = window.Tracking
    ? window.Tracking.generateEventId("Lead")
    : `Lead_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

  if (window.FunnelMonitor) {
    window.FunnelMonitor.stage("submitting");
  }

  if (window.Tracking && payload.email) {
    await window.Tracking.setUserEmail(payload.email);
  }

  const trackingPayload = window.Tracking
    ? window.Tracking.getFullTrackingPayload(leadEventId)
    : { eventId: leadEventId, sourceUrl: window.location.href };

  // QualifiedLead exists only for bands entirely at/above the partner bar. The id is
  // shared by the browser pixel and the server's CAPI copy so Meta counts it once.
  // The band itself is never attached to the event.
  const qualified = QUALIFIED_BANDS.includes(payload.creditScore);
  const qualifiedEventId =
    qualified && window.Tracking
      ? window.Tracking.generateEventId("QualifiedLead")
      : null;
  if (qualifiedEventId) {
    trackingPayload.qualifiedEventId = qualifiedEventId;
  }

  const timeToSubmitMs = window.FunnelMonitor?.getElapsedMs
    ? window.FunnelMonitor.getElapsedMs()
    : null;

  const response = await fetch("/api/leads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...payload,
      timeToSubmitMs,
      tracking: trackingPayload,
    }),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    const errMsg =
      (errBody as { error?: string }).error || `Failed to submit application (${response.status})`;
    if (window.Tracking) {
      window.Tracking.trackFormEvent("submit_error", errMsg);
    }
    if (window.FunnelMonitor) {
      window.FunnelMonitor.attempt("error", Date.now() - startedAt);
    }
    throw new Error(errMsg);
  }

  if (window.Tracking) {
    window.Tracking.trackLeadBrowser(
      { creditScore: payload.creditScore, employed: payload.employed },
      leadEventId,
    );
    if (qualifiedEventId) {
      window.Tracking.trackQualifiedLeadBrowser(qualifiedEventId);
    }
  }

  if (window.FunnelMonitor) {
    window.FunnelMonitor.stage("submitted");
    window.FunnelMonitor.attempt("submitted", Date.now() - startedAt);
  }
}
