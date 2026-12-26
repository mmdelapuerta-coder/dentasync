import {
  beginApiLoading,
  endApiLoading,
} from "./loadingStore";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

function accessToken() {
  return localStorage.getItem("amethyst_access_token");
}

function shouldTrackLoading(path, { method = "GET", silent = false, fullscreen } = {}) {
  if (silent) return false;
  // Session hydrate already has its own LoadingState in route guards.
  if (path === "/auth/me") return false;
  // Explicit opt-in for rare fullscreen mutation flows.
  if (fullscreen === true) return true;
  // Small actions (save/update/submit) use button-level busy states only.
  const verb = String(method || "GET").toUpperCase();
  if (verb !== "GET" && verb !== "HEAD") return false;
  return true;
}

async function request(path, { method = "GET", body, headers = {}, authenticated = true, silent = false, fullscreen, cache } = {}) {
  const requestHeaders = { ...headers };
  const token = accessToken();
  const track = shouldTrackLoading(path, { method, silent, fullscreen });

  if (authenticated && token) {
    requestHeaders.Authorization = `Bearer ${token}`;
  }
  if (path.startsWith("/dentist")) {
    const branchId = sessionStorage.getItem("dentasync.activeBranchId");
    if (branchId) requestHeaders["X-DentaSync-Branch"] = branchId;
  }

  if (body && !(body instanceof FormData)) {
    requestHeaders["Content-Type"] = "application/json";
  }

  if (track) beginApiLoading();
  try {
    try {
      const response = await fetch(`${API_BASE}${path}`, {
        method,
        headers: requestHeaders,
        ...(cache ? { cache } : {}),
        body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
      });

      const contentType = response.headers.get("content-type") || "";
      const data = contentType.includes("application/json") ? await response.json() : null;

      if (!response.ok) {
        throw new ApiError(data?.message || "Something went wrong. Please try again.", response.status, data);
      }

      return data;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const message = String(error?.message || "");
      if (error?.name === "TypeError" || /failed to fetch|networkerror|load failed|type error/i.test(message)) {
        throw new ApiError("The request could not be completed. Check the connection and try again.", 0);
      }
      throw new ApiError(message || "Something went wrong. Please try again.", 0);
    }
  } finally {
    if (track) endApiLoading();
  }
}

function filenameFromDisposition(header, fallback) {
  const match = String(header || "").match(/filename="?([^"]+)"?/i);
  return match?.[1] || fallback;
}

async function downloadWithProgress(path, filename, onProgress) {
  const token = accessToken();
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {
    throw new ApiError("Unable to export patient records. Check the connection and try again.", 0);
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.message || "Unable to export patient records.", response.status, data);
  }
  const total = Number(response.headers.get("content-length") || 0);
  if (!response.body) {
    const blob = await response.blob();
    if (onProgress) onProgress(100);
    saveBlob(blob, filenameFromDisposition(response.headers.get("content-disposition"), filename));
    return;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    if (onProgress) onProgress(total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null);
  }
  const blob = new Blob(chunks, {
    type: response.headers.get("content-type") || "application/octet-stream",
  });
  saveBlob(blob, filenameFromDisposition(response.headers.get("content-disposition"), filename));
}

function saveBlob(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
}

async function download(path, filename, { silent = false, fullscreen } = {}) {
  const token = accessToken();
  const track = shouldTrackLoading(path, { method: "GET", silent, fullscreen });
  if (track) beginApiLoading();
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ApiError(data?.message || "Unable to download the document.", response.status, data);
    }

    const blob = await response.blob();
    saveBlob(blob, filenameFromDisposition(response.headers.get("content-disposition"), filename));
  } finally {
    if (track) endApiLoading();
  }
}

async function fetchAuthorizedBlob(path, { silent = false } = {}) {
  const token = accessToken();
  const track = shouldTrackLoading(path, { method: "GET", silent });
  if (track) beginApiLoading();
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ApiError(data?.message || "Unable to open the document.", response.status, data);
    }
    const blob = await response.blob();
    return {
      blob,
      mimeType: String(response.headers.get("content-type") || blob.type || "").toLowerCase(),
      filename: filenameFromDisposition(response.headers.get("content-disposition"), "document"),
    };
  } finally {
    if (track) endApiLoading();
  }
}

export const api = {
  login: (body) => request("/auth/login", { method: "POST", body, authenticated: false }),
  register: (body) => request("/auth/register", { method: "POST", body, authenticated: false }),
  resendOtp: (body) => request("/auth/send-otp", { method: "POST", body, authenticated: false }),
  verifyOtp: (body) => request("/auth/verify-otp", { method: "POST", body, authenticated: false }),
  requestPasswordReset: (body) =>
    request("/auth/forgot-password", { method: "POST", body, authenticated: false }),
  resetPassword: (body) =>
    request("/auth/reset-password", { method: "POST", body, authenticated: false }),
  getCurrentUser: () => request("/auth/me"),
  getDashboard: (options = {}) => request("/patient/dashboard", options),
  getCatalog: () => request("/patient/catalog"),
  getBookingBranches: () => request("/patient/branches"),
  getAppointmentAvailability: (date, branchId, durationMinutes) => {
    const params = new URLSearchParams({ date });
    if (branchId != null && branchId !== "") params.set("branchId", String(branchId));
    if (Number(durationMinutes) > 0) params.set("durationMinutes", String(Number(durationMinutes)));
    return request(`/patient/availability?${params}`);
  },
  getAppointments: (options = {}) => request("/patient/appointments", options),
  createAppointment: (body) => request("/patient/appointments", { method: "POST", body }),
  cancelAppointment: (appointmentId, body = {}) =>
    request(`/patient/appointments/${appointmentId}/cancel`, { method: "PATCH", body }),
  rescheduleAppointment: (appointmentId, body) =>
    request(`/patient/appointments/${appointmentId}/reschedule`, { method: "POST", body }),
  getQueue: (options = {}) => request("/patient/queue", options),
  getPublicQueueDisplay: (options = {}) =>
    request("/public/queue-display", { authenticated: false, ...options }),
  getPublicClinicInfo: () => request("/public/clinic-info", { authenticated: false, silent: true }),
  checkIn: (appointmentId) =>
    request("/patient/queue/check-in", { method: "POST", body: { appointmentId } }),
  getClinicAssistantStatus: () => request("/patient/assistant/status", { silent: true }),
  getClinicAssistantConversations: () =>
    request("/patient/assistant/conversations", { silent: true }),
  getClinicAssistantConversation: (conversationId) =>
    request(`/patient/assistant/conversations/${encodeURIComponent(conversationId)}`, {
      silent: true,
    }),
  askClinicAssistant: ({ message, question, image, conversationId } = {}) => {
    if (image) {
      const body = new FormData();
      body.append("message", message || question || "");
      body.append("question", question || message || "");
      body.append("image", image);
      if (conversationId) body.append("conversationId", conversationId);
      return request("/patient/assistant/chat", { method: "POST", body });
    }
    return request("/patient/assistant/chat", {
      method: "POST",
      body: { message, question, conversationId },
    });
  },
  getXrays: () => request("/patient/xrays"),
  uploadXray: (file) => {
    const body = new FormData();
    body.append("xray", file);
    return request("/patient/uploads/xray", { method: "POST", body });
  },
  getDependents: () => request("/patient/dependents"),
  getDependent: (dependentId) => request(`/patient/dependents/${dependentId}`),
  addDependent: (body) => request("/patient/dependents", { method: "POST", body }),
  removeDependent: (dependentId, body = { confirmed: true }) =>
    request(`/patient/dependents/${dependentId}`, { method: "DELETE", body }),
  switchToDependent: (dependentUserId) =>
    request("/patient/session/act-as", {
      method: "POST",
      body: { dependentUserId },
    }),
  switchToPrincipal: () =>
    request("/patient/session/clear", { method: "POST", body: {} }),
  getPatientSession: () => request("/patient/session"),
  updateQueueNotifications: (notifyWhenNear) =>
    request("/patient/queue/notifications", {
      method: "PATCH",
      body: { notifyWhenNear },
    }),
  getRecords: (params = {}) => {
    const search = new URLSearchParams(
      Object.entries(params).filter(([, value]) => value)
    );
    return request(`/patient/records${search.size ? `?${search}` : ""}`);
  },
  downloadRecordDocument: (recordId, document) =>
    download(
      `/patient/records/${recordId}/documents/${document.id}/download`,
      document.name
    ),
  downloadPortalDocument: (document) =>
    download(`/patient/documents/${document.id}/download`, document.name),
  uploadHmoAuthorization: (file) => {
    const data = new FormData();
    data.append("file", file);
    return request("/patient/uploads/hmo-authorization", { method: "POST", body: data });
  },
  acceptDocumentUploadConsent: () =>
    request("/patient/consents/document-upload", {
      method: "POST",
      body: { accepted: true },
      silent: true,
    }),
  uploadMedicalDocument: (file, category, description, consentId) => {
    const data = new FormData();
    data.append("file", file);
    if (category) data.append("category", category);
    if (description) data.append("description", description);
    if (consentId) data.append("consentId", consentId);
    return request("/patient/uploads/medical-document", { method: "POST", body: data, silent: true });
  },
  removeMedicalDocument: (documentId) =>
    request(`/patient/uploads/medical-document/${documentId}`, { method: "DELETE", silent: true }),
  getProfile: () => request("/patient/profile"),
  updateProfile: (body) => request("/patient/profile", { method: "PUT", body }),
  updatePreferences: (body) => request("/patient/preferences", { method: "PUT", body }),
  getSecurity: () => request("/patient/security"),
  updatePassword: (body) => request("/patient/security/password", { method: "PUT", body }),
  getNotifications: () => request("/patient/notifications"),
  markNotificationRead: (notificationId) =>
    request(`/patient/notifications/${notificationId}/read`, { method: "PATCH" }),
  markAllNotificationsRead: () => request("/patient/notifications/read-all", { method: "PATCH" }),
  getStaffDashboard: (options = {}) => request("/staff/dashboard", options),
  getStaffBranchContext: (options = {}) => request("/staff/branch-context", options),
  getStaffCheckIns: (options = {}) => {
    const { query = {}, ...requestOptions } = options;
    const params = new URLSearchParams();
    if (query.range) params.set("range", query.range);
    if (query.date) params.set("date", query.date);
    if (query.month != null && query.month !== "") params.set("month", String(query.month));
    if (query.year != null && query.year !== "") params.set("year", String(query.year));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return request(`/staff/check-ins${suffix}`, requestOptions);
  },
  staffCheckIn: (body) => request("/staff/check-in", { method: "POST", body }),
  getStaffRfidEvents: (sinceId = 0, options = {}) =>
    request(`/staff/rfid-events?sinceId=${encodeURIComponent(sinceId)}`, { silent: true, ...options }),
  getStaffWalkInQrSession: (options = {}) =>
    request("/staff/check-in/qr-session", { silent: true, ...options }),
  createStaffWalkInQrSession: () => request("/staff/check-in/qr-session", { method: "POST" }),
  revokeStaffWalkInQrSession: (sessionId) =>
    request(`/staff/check-in/qr-session/${sessionId}/revoke`, { method: "POST" }),
  validateWalkInQr: (token) =>
    request(`/public/walk-in-check-in/${encodeURIComponent(token)}`, { authenticated: false }),
  redeemWalkInQr: (token) =>
    request("/patient/walk-in-check-in", { method: "POST", body: { token } }),
  getStaffQueue: (options = {}) => {
    const { query = {}, ...requestOptions } = options;
    const params = new URLSearchParams();
    if (query.status) params.set("status", query.status);
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return request(`/staff/queue${suffix}`, requestOptions);
  },
  getStaffQueueSummary: (options = {}) => request("/staff/queue/summary", options),
  recalculateStaffQueueEstimates: () =>
    request("/staff/queue/recalculate-estimates", { method: "POST" }),
  resetStaffQueue: () => request("/staff/queue/reset", { method: "POST" }),
  updateStaffQueue: (queueEntryId, body) =>
    request(`/staff/queue/${queueEntryId}`, { method: "PATCH", body }),
  getStaffAppointments: (tab = "today", extra = {}) => {
    const params = new URLSearchParams();
    params.set("tab", tab);
    if (extra.when) params.set("when", extra.when);
    return request(`/staff/appointments?${params.toString()}`);
  },
  lookupStaffRfid: (rfidTag) =>
    request(`/staff/rfid-lookup?rfidTag=${encodeURIComponent(rfidTag)}`),
  getStaffAppointment: (appointmentId) => request(`/staff/appointments/${appointmentId}`),
  updateStaffAppointment: (appointmentId, body) =>
    request(`/staff/appointments/${appointmentId}`, { method: "PATCH", body }),
  getStaffDentistAvailability: () => request("/staff/dentist-availability"),
  getStaffPatients: (search = "", options = {}) =>
    request(`/staff/patients${search ? `?search=${encodeURIComponent(search)}` : ""}`, options),
  createStaffPatient: (body) => request("/staff/patients", { method: "POST", body }),
  getStaffPatient: (patientId, options = {}) => request(`/staff/patients/${patientId}`, options),
  updateStaffPatient: (patientId, body) =>
    request(`/staff/patients/${patientId}`, { method: "PATCH", body }),
  addStaffTreatment: (patientId, body) =>
    request(`/staff/patients/${patientId}/treatments`, { method: "POST", body }),
  updateStaffTreatment: (patientId, treatmentId, body) =>
    request(`/staff/patients/${patientId}/treatments/${treatmentId}`, { method: "PUT", body }),
  deleteStaffTreatment: (patientId, treatmentId) =>
    request(`/staff/patients/${patientId}/treatments/${treatmentId}`, { method: "DELETE" }),
  getStaffPatientPayments: (patientId, options = {}) =>
    request(`/staff/patients/${patientId}/payments`, { silent: true, ...options }),
  getStaffXrays: (patientId, options = {}) =>
    request(`/staff/patients/${patientId}/xrays`, { silent: true, ...options }),
  getStaffDentalDocuments: (patientId, options = {}) =>
    request(`/staff/patients/${patientId}/dental-documents`, { silent: true, ...options }),
  uploadStaffXray: (patientId, file) => {
    const body = new FormData();
    body.append("xray", file);
    return request(`/staff/patients/${patientId}/xrays`, { method: "POST", body });
  },
  uploadStaffDentalDocument: (patientId, file, { category, notes } = {}) => {
    const body = new FormData();
    body.append("file", file);
    if (category) body.append("category", category);
    if (notes) body.append("notes", notes);
    return request(`/staff/patients/${patientId}/dental-documents`, { method: "POST", body });
  },
  viewStaffXray: (patientId, document) =>
    fetchAuthorizedBlob(`/staff/patients/${patientId}/xrays/${document.id}/download?inline=1`),
  viewStaffDentalDocument: (patientId, document) =>
    fetchAuthorizedBlob(`/staff/patients/${patientId}/dental-documents/${document.id}/download?inline=1`),
  downloadStaffXray: (patientId, document) =>
    download(
      `/staff/patients/${patientId}/xrays/${document.id}/download`,
      document.filename || document.name || "x-ray"
    ),
  downloadStaffDentalDocument: (patientId, document) =>
    download(
      `/staff/patients/${patientId}/dental-documents/${document.id}/download`,
      document.filename || document.name || "dental-document"
    ),
  replaceStaffDentalDocument: (patientId, documentId, file) => {
    const body = new FormData();
    body.append("file", file);
    return request(`/staff/patients/${patientId}/dental-documents/${documentId}/replace`, {
      method: "POST",
      body,
    });
  },
  reviewStaffDocumentRetention: (patientId, documentId, action) =>
    request(`/staff/patients/${patientId}/dental-documents/${documentId}/retention`, {
      method: "PATCH",
      body: { action },
      silent: true,
    }),
  getStaffMedicalDocuments: (patientId, options = {}) =>
    request(`/staff/patients/${patientId}/medical-documents`, { silent: true, ...options }),
  viewStaffMedicalDocument: (patientId, document) =>
    fetchAuthorizedBlob(
      `/staff/patients/${patientId}/medical-documents/${document.id}/download?inline=1`
    ),
  downloadStaffMedicalDocument: (patientId, document) =>
    download(
      `/staff/patients/${patientId}/medical-documents/${document.id}/download`,
      document.filename || document.name || "dental-document"
    ),
  reviewStaffMedicalDocument: (patientId, documentId) =>
    request(`/staff/patients/${patientId}/medical-documents/${documentId}`, {
      method: "PATCH",
      body: { status: "reviewed" },
      silent: true,
    }),
  upsertStaffDentalChart: (patientId, body) =>
    request(`/staff/patients/${patientId}/dental-chart`, { method: "PUT", body }),
  deleteStaffDentalChartTooth: (patientId, toothNumber) =>
    request(`/staff/patients/${patientId}/dental-chart/${encodeURIComponent(toothNumber)}`, {
      method: "DELETE",
    }),
  reviewStaffQueueVisit: (patientId, queueId, body) =>
    request(`/staff/patients/${patientId}/queue-visits/${queueId}/review`, { method: "POST", body }),
  updateStaffPatientTreatmentPayment: (patientId, treatmentId, body) =>
    request(`/staff/patients/${patientId}/treatments/${treatmentId}`, { method: "PATCH", body }),
  getStaffBilling: (search = "") =>
    request(`/staff/billing${search ? `?search=${encodeURIComponent(search)}` : ""}`),
  createStaffInvoice: (body) => request("/staff/billing", { method: "POST", body }),
  getStaffInvoice: (invoiceId) => request(`/staff/billing/${invoiceId}`),
  updateStaffInvoice: (invoiceId, body) =>
    request(`/staff/billing/${invoiceId}`, { method: "PATCH", body }),
  getStaffNotifications: () => request("/staff/notifications"),
  markStaffNotificationRead: (notificationId) =>
    request(`/staff/notifications/${notificationId}/read`, { method: "PATCH" }),
  markAllStaffNotificationsRead: () =>
    request("/staff/notifications/read-all", { method: "PATCH" }),
  updateStaffNotificationAction: (notificationId, body) =>
    request(`/staff/notifications/${notificationId}/action`, { method: "PATCH", body }),
  sendStaffSms: (body) => request("/staff/notifications/sms", { method: "POST", body }),
  previewStaffSms: (body) => request("/staff/notifications/sms/preview", { method: "POST", body }),
  getStaffSmsLogs: (query = {}) => {
    const params = new URLSearchParams();
    if (query.limit) params.set("limit", String(query.limit));
    if (query.appointmentId) params.set("appointmentId", String(query.appointmentId));
    if (query.patientUserId) params.set("patientUserId", String(query.patientUserId));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return request(`/staff/sms-logs${suffix}`);
  },
  getAdminSmsLogs: (query = {}) => {
    const params = new URLSearchParams();
    if (query.limit) params.set("limit", String(query.limit));
    if (query.appointmentId) params.set("appointmentId", String(query.appointmentId));
    if (query.patientUserId) params.set("patientUserId", String(query.patientUserId));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return request(`/admin/sms-logs${suffix}`);
  },
  verifyStaffAppointmentHmo: (appointmentId, body) =>
    request(`/staff/appointments/${appointmentId}/hmo-verification`, { method: "PATCH", body }),
  getStaffHmoSubmissions: (status = "pending_verification") =>
    request(`/staff/hmo-submissions?status=${encodeURIComponent(status)}`),
  verifyStaffHmoSubmission: (submissionId, body) =>
    request(`/staff/hmo-submissions/${submissionId}`, { method: "PATCH", body }),
  getStaffProfile: () => request("/staff/profile"),
  updateStaffProfile: (body) => request("/staff/profile", { method: "PUT", body }),
  updateStaffPassword: (body) => request("/staff/profile/password", { method: "POST", body }),
  downloadStaffExport: (report) =>
    download(`/staff/export/${encodeURIComponent(report)}`, `${report}-log.csv`),
  getDentistDashboard: (options = {}) => request("/dentist/dashboard", options),
  getDentistBranchContext: (options = {}) => request("/dentist/branch-context", options),
  getDentistQueue: (tab = "ongoing", options = {}) =>
    request(`/dentist/queue?tab=${encodeURIComponent(tab)}`, options),
  recalculateDentistQueueEstimates: () =>
    request("/dentist/queue/recalculate-estimates", { method: "POST" }),
  callNextDentistPatient: (options = {}) =>
    request("/dentist/queue/call-next", { method: "POST", silent: true, ...options }),
  updateDentistQueue: (queueEntryId, body, options = {}) =>
    request(`/dentist/queue/${queueEntryId}`, { method: "PATCH", body, silent: true, ...options }),
  startDentistTreatment: (queueEntryId, body, options = {}) =>
    request(`/dentist/queue/${queueEntryId}/start-treatment`, { method: "POST", body, silent: true, ...options }),
  addDentistQueueProcedure: (queueEntryId, body, options = {}) =>
    request(`/dentist/queue/${queueEntryId}/procedures`, { method: "POST", body, silent: true, ...options }),
  getDentistAppointments: () => request("/dentist/appointments"),
  getDentistPatients: (search = "", options = {}) =>
    request(`/dentist/patients${search ? `?search=${encodeURIComponent(search)}` : ""}`, options),
  createDentistPatient: (body) => request("/dentist/patients", { method: "POST", body }),
  getDentistPatient: (patientId, options = {}) =>
    request(`/dentist/patients/${patientId}`, options),
  getDentistRecordBranches: () => request("/dentist/record-branches"),
  requestDentistRecordAccess: (patientId, body) =>
    request(`/dentist/patients/${patientId}/access-requests`, { method: "POST", body }),
  unlockDentistRecordAccess: (patientId, body) =>
    request(`/dentist/patients/${patientId}/record-access`, { method: "POST", body }),
  createDentistRecordAccessChallenge: (patientId, body) =>
    request(`/dentist/patients/${patientId}/access-challenges`, { method: "POST", body }),
  getDentistRecordAccessChallenge: (patientId, challengeId) =>
    request(`/dentist/patients/${patientId}/access-challenges/${challengeId}`),
  getRecordAccessApprover: () => request("/record-access/approver"),
  previewRecordAccessChallenge: (code) =>
    request(`/record-access/challenges/${encodeURIComponent(String(code || "").trim())}`),
  approveRecordAccessChallenge: (code, body = {}) =>
    request(`/record-access/challenges/${encodeURIComponent(String(code || "").trim())}/approve`, {
      method: "POST",
      body,
    }),
  getDentistRecordAccessRequests: () => request("/dentist/record-access-requests"),
  decideDentistRecordAccess: (requestId, decision) =>
    request(`/dentist/record-access-requests/${requestId}/decision`, { method: "POST", body: { decision } }),
  saveDentistWellnessAssessment: (patientId, body, options = {}) =>
    request(`/dentist/patients/${patientId}/wellness-assessment`, {
      method: "PUT",
      body,
      silent: true,
      ...options,
    }),
  getDentistPatientXrays: (patientId, options = {}) =>
    request(`/dentist/patients/${patientId}/xrays`, options),
  getDentistDentalDocuments: (patientId, options = {}) =>
    request(`/dentist/patients/${patientId}/dental-documents`, { silent: true, ...options }),
  uploadDentistDentalDocument: (patientId, file, { category, notes } = {}) => {
    const body = new FormData();
    body.append("file", file);
    if (category) body.append("category", category);
    if (notes) body.append("notes", notes);
    return request(`/dentist/patients/${patientId}/dental-documents`, { method: "POST", body });
  },
  viewDentistDentalDocument: (patientId, document) =>
    fetchAuthorizedBlob(`/dentist/patients/${patientId}/dental-documents/${document.id}/download?inline=1`),
  downloadDentistDentalDocument: (patientId, document) =>
    download(
      `/dentist/patients/${patientId}/dental-documents/${document.id}/download`,
      document.filename || document.name || "dental-document"
    ),
  replaceDentistDentalDocument: (patientId, documentId, file) => {
    const body = new FormData();
    body.append("file", file);
    return request(`/dentist/patients/${patientId}/dental-documents/${documentId}/replace`, {
      method: "POST",
      body,
    });
  },
  reviewDentistDocumentRetention: (patientId, documentId, action) =>
    request(`/dentist/patients/${patientId}/dental-documents/${documentId}/retention`, {
      method: "PATCH",
      body: { action },
      silent: true,
    }),
  getDentistMedicalDocuments: (patientId, options = {}) =>
    request(`/dentist/patients/${patientId}/medical-documents`, { silent: true, ...options }),
  viewDentistMedicalDocument: (patientId, document) =>
    fetchAuthorizedBlob(
      `/dentist/patients/${patientId}/medical-documents/${document.id}/download?inline=1`
    ),
  downloadDentistMedicalDocument: (patientId, document) =>
    download(
      `/dentist/patients/${patientId}/medical-documents/${document.id}/download`,
      document.filename || document.name || "dental-document"
    ),
  reviewDentistMedicalDocument: (patientId, documentId) =>
    request(`/dentist/patients/${patientId}/medical-documents/${documentId}`, {
      method: "PATCH",
      body: { status: "reviewed" },
      silent: true,
    }),
  getDentistProfile: () => request("/dentist/profile"),
  updateDentistProfile: (body) => request("/dentist/profile", { method: "PUT", body }),
  getDentistNotifications: (options = {}) => request("/dentist/notifications", options),
  markDentistNotificationRead: (id) => request(`/dentist/notifications/${id}/read`, { method: "PATCH" }),
  markAllDentistNotificationsRead: () => request("/dentist/notifications/read-all", { method: "PATCH" }),
  getAdminDashboard: (options = {}) => {
    const { query = {}, ...requestOptions } = options;
    const params = new URLSearchParams();
    if (query.branchId) params.set("branchId", String(query.branchId));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    return request(`/admin/dashboard${suffix}`, requestOptions);
  },
  getAdminStatus: (options = {}) => request("/admin/status", options),
  getAdminPatients: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/patients${search.size ? `?${search}` : ""}`);
  },
  getAdminClinicalRecords: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/clinical-records${search.size ? `?${search}` : ""}`);
  },
  previewAdminClinicalExport: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/clinical-records/export/preview${search.size ? `?${search}` : ""}`, { silent: true });
  },
  downloadAdminClinicalExport: (params = {}, onProgress) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    const query = search.size ? `?${search}` : "";
    return downloadWithProgress(
      `/admin/clinical-records/export.xlsx${query}`,
      "DentaSync_Patient_Records.xlsx",
      onProgress
    );
  },
  getAdminClinicalRecord: (id) => request(`/admin/clinical-records/${id}`),
  createAdminPatient: () =>
    Promise.reject(new ApiError("Administrators cannot create patient accounts.", 403)),
  updateAdminPatient: (id, body) => request(`/admin/patients/${id}`, { method: "PATCH", body }),
  getAdminPatient: (id) => request(`/admin/patients/${id}`),
  updateDentistPatient: (id, body) => request(`/dentist/patients/${id}`, { method: "PATCH", body }),
  deleteDentistPatient: (id) => request(`/dentist/patients/${id}`, { method: "DELETE" }),
  getDentistDentalChart: (patientId, options = {}) =>
    request(`/dentist/patients/${patientId}/dental-chart`, options),
  getStaffDentalChart: (patientId, options = {}) =>
    request(`/staff/patients/${patientId}/dental-chart`, options),
  upsertDentistDentalChart: (patientId, body) =>
    request(`/dentist/patients/${patientId}/dental-chart`, { method: "PUT", body }),
  deleteDentistDentalChartTooth: (patientId, toothNumber) =>
    request(`/dentist/patients/${patientId}/dental-chart/${encodeURIComponent(toothNumber)}`, {
      method: "DELETE",
    }),
  addDentistTreatment: (patientId, body) =>
    request(`/dentist/patients/${patientId}/treatments`, { method: "POST", body }),
  reviewDentistQueueVisit: (patientId, queueId, body) =>
    request(`/dentist/patients/${patientId}/queue-visits/${queueId}/review`, { method: "POST", body }),
  reviewDentistQueueEntry: (queueId, body) =>
    request(`/dentist/queue/${queueId}/review`, { method: "POST", body }),
  updateDentistTreatment: (patientId, treatmentId, body) =>
    request(`/dentist/patients/${patientId}/treatments/${treatmentId}`, { method: "PUT", body }),
  deleteDentistTreatment: (patientId, treatmentId) =>
    request(`/dentist/patients/${patientId}/treatments/${treatmentId}`, { method: "DELETE" }),
  setDentistProcedureDuration: (queueEntryId, body) =>
    request(`/dentist/queue/${queueEntryId}/duration`, { method: "PATCH", body }),
  getAdminBranches: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/branches${search.size ? `?${search}` : ""}`);
  },
  getAdminRecordAccessRequests: () => request("/admin/record-access-requests"),
  getAdminRecordAccessSettings: () => request("/admin/record-access-settings"),
  saveAdminRecordAccessSettings: (body) => request("/admin/record-access-settings", { method: "PUT", body }),
  decideAdminRecordAccess: (requestId, decision) =>
    request(`/admin/record-access-requests/${requestId}/decision`, { method: "POST", body: { decision } }),
  getAdminBranch: (id) => request(`/admin/branches/${id}`),
  createAdminBranch: (body) => request("/admin/branches", { method: "POST", body }),
  updateAdminBranch: (id, body) => request(`/admin/branches/${id}`, { method: "PATCH", body }),
  setAdminBranchStatus: (id, status) => request(`/admin/branches/${id}/status`, { method: "POST", body: { status } }),
  getAdminStaff: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/staff${search.size ? `?${search}` : ""}`);
  },
  createAdminStaff: (body) => request("/admin/staff", { method: "POST", body }),
  updateAdminStaff: (id, body) => request(`/admin/staff/${id}`, { method: "PATCH", body }),
  getAdminDentists: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/dentists${search.size ? `?${search}` : ""}`);
  },
  createAdminDentist: (body) => request("/admin/dentists", { method: "POST", body }),
  updateAdminDentist: (id, body) => request(`/admin/dentists/${id}`, { method: "PATCH", body }),
  getAdminDentistAuthorizationCredential: (id) =>
    request(`/admin/dentists/${id}/authorization-credential`, { cache: "no-store" }),
  setAdminDentistAuthorizationCredential: (id, body) =>
    request(`/admin/dentists/${id}/authorization-credential`, { method: "PUT", body }),
  verifyAdminDentistAuthorizationCredential: (id, body) =>
    request(`/admin/dentists/${id}/authorization-credential/verify-view`, { method: "POST", body }),
  revealAdminDentistAuthorizationCredential: (id, body) =>
    request(`/admin/dentists/${id}/authorization-credential/reveal`, { method: "POST", body }),
  revokeAdminDentistAuthorizationCredential: (id) =>
    request(`/admin/dentists/${id}/authorization-credential`, { method: "DELETE" }),
  getAdminAccounts: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/accounts${search.size ? `?${search}` : ""}`);
  },
  updateAdminAccountStatus: (id, body) => request(`/admin/accounts/${id}/status`, { method: "PATCH", body }),
  updateAdminAccountLifecycle: (id, action) =>
    request(`/admin/accounts/${id}/lifecycle`, { method: "PATCH", body: { action } }),
  updateAdminAccountRole: (id, role) =>
    request(`/admin/accounts/${id}/role`, { method: "PATCH", body: { role } }),
  resetAdminAccountPassword: (id, body = {}) =>
    request(`/admin/accounts/${id}/reset-password`, { method: "POST", body }),
  deleteAdminAccount: (id) => request(`/admin/accounts/${id}`, { method: "DELETE" }),
  getAdminPendingRegistrations: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/registrations/pending${search.size ? `?${search}` : ""}`);
  },
  getAdminRejectedRegistrations: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/registrations/rejected${search.size ? `?${search}` : ""}`);
  },
  approveAdminRegistration: (id) => request(`/admin/registrations/${id}/approve`, { method: "POST" }),
  rejectAdminRegistration: (id) => request(`/admin/registrations/${id}/reject`, { method: "POST" }),
  getAdminPendingDependents: () => request("/admin/dependents/pending"),
  getAdminDependent: (id) => request(`/admin/dependents/${id}`),
  approveAdminDependent: (id) => request(`/admin/dependents/${id}/approve`, { method: "POST" }),
  rejectAdminDependent: (id, body = { confirmed: true }) =>
    request(`/admin/dependents/${id}/reject`, { method: "POST", body }),
  getAdminArchivedRecords: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/archived${search.size ? `?${search}` : ""}`);
  },
  permanentlyDeleteAdminArchived: (id) =>
    request(`/admin/archived/${id}`, { method: "DELETE", body: { confirm: "delete" } }),
  getAdminSchedules: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/schedules${search.size ? `?${search}` : ""}`);
  },
  getAdminClinicSchedule: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/clinic-schedule${search.size ? `?${search}` : ""}`);
  },
  getAdminClinicScheduleDay: (date, params = {}) => {
    const search = new URLSearchParams({ date });
    if (params.branchId) search.set("branchId", params.branchId);
    return request(`/admin/clinic-schedule/day?${search}`);
  },
  saveAdminClinicScheduleDay: (body) =>
    request("/admin/clinic-schedule/day", { method: "PUT", body }),
  saveAdminClinicScheduleSlots: (body) =>
    request("/admin/clinic-schedule/slots", { method: "PUT", body }),
  saveAdminClinicScheduleDefaults: (body) =>
    request("/admin/clinic-schedule/defaults", { method: "PUT", body }),
  createAdminSchedule: (body) => request("/admin/schedules", { method: "POST", body }),
  updateAdminSchedule: (id, body) => request(`/admin/schedules/${id}`, { method: "PATCH", body }),
  deleteAdminSchedule: (id) => request(`/admin/schedules/${id}`, { method: "DELETE" }),
  getAdminAiSettings: () => request("/admin/ai-settings"),
  updateAdminAiSettings: (body) => request("/admin/ai-settings", { method: "PUT", body }),
  getAdminClinicServices: () => request("/admin/clinic-services"),
  updateAdminClinicServices: (body) => request("/admin/clinic-services", { method: "PUT", body }),
  getAdminAuditLogs: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/audit-logs${search.size ? `?${search}` : ""}`);
  },
  runAdminSecurityAudit: () => request("/admin/audit/run", { method: "POST" }),
  getAdminAppointments: (params = {}) => {
    const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value || value === 0));
    return request(`/admin/appointments${search.size ? `?${search}` : ""}`);
  },
  updateAdminAppointment: (id, body) => request(`/admin/appointments/${id}`, { method: "PATCH", body }),
  getAdminAnalytics: (range = "month", extras = {}) => {
    const search = new URLSearchParams({ range, ...Object.fromEntries(Object.entries(extras).filter(([, value]) => value)) });
    return request(`/admin/analytics?${search}`);
  },
  getAdminSettings: () => request("/admin/settings"),
  updateAdminSettings: (body) => request("/admin/settings", { method: "PUT", body }),
  getAdminSecurity: () => request("/admin/security"),
  getAdminSystemHealth: () => request("/admin/system-health"),
  getAdminSync: () => request("/admin/sync"),
  runAdminSync: () => request("/admin/sync", { method: "POST" }),
  getAdminDocumentSyncJobs: () => request("/admin/sync/documents"),
  getAdminDocumentSyncJob: (id) => request(`/admin/sync/documents/${id}`),
  uploadAdminDocumentSync: (file, sourceType = "soft_copy") => {
    const data = new FormData();
    data.append("document", file);
    data.append("sourceType", sourceType);
    return request("/admin/sync/documents", { method: "POST", body: data });
  },
  updateAdminDocumentSync: (id, body) =>
    request(`/admin/sync/documents/${id}`, { method: "PUT", body }),
  previewAdminDocumentSyncMatch: (id, body) =>
    request(`/admin/sync/documents/${id}/match-preview`, { method: "POST", body }),
  commitAdminDocumentSync: (id, body) =>
    request(`/admin/sync/documents/${id}/commit`, { method: "POST", body }),
  async getAdminDocumentSyncFileBlob(id) {
    const token = accessToken();
    const response = await fetch(`${API_BASE}/admin/sync/documents/${id}/file`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ApiError(data?.message || "Unable to load document preview.", response.status, data);
    }
    return response.blob();
  },
  getAdminPatientDocuments: (userId) => request(`/admin/patients/${userId}/documents`, { silent: true }),
  getAdminNotifications: (options = {}) => request("/admin/notifications", options),
  markAdminNotificationRead: (id) => request(`/admin/notifications/${id}/read`, { method: "PATCH" }),
  markAllAdminNotificationsRead: () => request("/admin/notifications/read-all", { method: "PATCH" }),
  listAdminRfidAssignments: (search = "") =>
    request(`/admin/rfid${search ? `?search=${encodeURIComponent(search)}` : ""}`),
  assignAdminRfid: (body) => request("/admin/rfid", { method: "PUT", body }),
  clearAdminRfid: (userId) => request(`/admin/rfid/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  getAdminProfile: () => request("/admin/profile"),
  updateAdminProfile: (body) => request("/admin/profile", { method: "PUT", body }),
  updateAdminPassword: (body) => request("/admin/password", { method: "PUT", body }),
  downloadAdminExport: (report) =>
    download(`/admin/export/${encodeURIComponent(report)}`, `${report}-export.csv`),
  getAdminBackups: () => request("/admin/backups"),
  getAdminBackup: (id) => request(`/admin/backups/${encodeURIComponent(id)}`),
  createAdminBackup: () => request("/admin/backups", { method: "POST" }),
  createAdminPostgresBackup: () => request("/admin/backups/postgres", { method: "POST" }),
  testRestoreAdminDump: (id) =>
    request(`/admin/backups/${encodeURIComponent(id)}/dump-test-restore`, { method: "POST" }),
  updateAdminBackupSettings: (body) => request("/admin/backups/settings", { method: "PUT", body }),
  restoreAdminBackup: (id, body) =>
    request(`/admin/backups/${encodeURIComponent(id)}/restore`, { method: "POST", body }),
  validateAdminBackup: (id) =>
    request(`/admin/backups/${encodeURIComponent(id)}/validate`, { method: "POST" }),
  isolatedRestoreAdminBackup: (id) =>
    request(`/admin/backups/${encodeURIComponent(id)}/isolated-restore`, { method: "POST" }),
  transferAdminBackup: (id) =>
    request(`/admin/backups/${encodeURIComponent(id)}/transfer`, { method: "POST" }),
  deleteAdminBackup: (id, body) =>
    request(`/admin/backups/${encodeURIComponent(id)}`, { method: "DELETE", body }),
  downloadAdminBackup: (id, filename) =>
    download(`/admin/backups/${encodeURIComponent(id)}/download`, filename || "dentasync-backup.dsb"),
  uploadAdminBackup: (file) => {
    const data = new FormData();
    data.append("backup", file);
    return request("/admin/backups/upload", { method: "POST", body: data });
  },
  getDentistPrescriptions: (params = {}) => {
    const search = new URLSearchParams(
      Object.entries(params).filter(([, value]) => value || value === 0)
    );
    return request(`/dentist/prescriptions${search.size ? `?${search}` : ""}`);
  },
  getDentistPrescription: (id) => request(`/dentist/prescriptions/${id}`),
  getDentistPatientPrescriptions: (patientId) =>
    request(`/dentist/patients/${patientId}/prescriptions`),
  createDentistPrescription: (body) => request("/dentist/prescriptions", { method: "POST", body }),
  updateDentistPrescription: (id, body) =>
    request(`/dentist/prescriptions/${id}`, { method: "PATCH", body }),
  submitDentistPrescription: (id) => request(`/dentist/prescriptions/${id}/submit`, { method: "POST" }),
  authorizeDentistPrescription: (id, body) =>
    request(`/dentist/prescriptions/${id}/authorize`, { method: "POST", body }),
  cancelDentistPrescription: (id) => request(`/dentist/prescriptions/${id}/cancel`, { method: "POST" }),
  viewDentistPrescriptionPdf: (id) => fetchAuthorizedBlob(`/dentist/prescriptions/${id}/pdf?inline=1`),
  downloadDentistPrescriptionPdf: (id, filename) =>
    download(`/dentist/prescriptions/${id}/pdf`, filename || "prescription.pdf"),
  getStaffPrescriptions: (params = {}) => {
    const search = new URLSearchParams(
      Object.entries(params).filter(([, value]) => value || value === 0)
    );
    return request(`/staff/prescriptions${search.size ? `?${search}` : ""}`);
  },
  getStaffPrescription: (id) => request(`/staff/prescriptions/${id}`),
  getStaffPatientPrescriptions: (patientId) =>
    request(`/staff/patients/${patientId}/prescriptions`),
  processStaffPrescription: (id) => request(`/staff/prescriptions/${id}/process`, { method: "POST" }),
  returnStaffPrescription: (id, reason) =>
    request(`/staff/prescriptions/${id}/return`, { method: "POST", body: { reason } }),
  generateStaffPrescriptionPdf: (id, body = {}) =>
    request(`/staff/prescriptions/${id}/generate`, { method: "POST", body }),
  confirmStaffPrescriptionReview: (id, body = {}) =>
    request(`/staff/prescriptions/${id}/confirm-review`, { method: "POST", body }),
  prepareStaffPrescriptionSend: (id) =>
    request(`/staff/prescriptions/${id}/prepare-send`, { method: "POST" }),
  sendStaffPrescription: (id, body) =>
    request(`/staff/prescriptions/${id}/send`, { method: "POST", body }),
  retryStaffPrescriptionSend: (id, body) =>
    request(`/staff/prescriptions/${id}/retry-send`, { method: "POST", body }),
  viewStaffPrescriptionPdf: (id) => fetchAuthorizedBlob(`/staff/prescriptions/${id}/pdf?inline=1`),
  downloadStaffPrescriptionPdf: (id, filename) =>
    download(`/staff/prescriptions/${id}/pdf`, filename || "prescription.pdf"),
  viewStaffPrescriptionJpeg: (id, page = 1) =>
    fetchAuthorizedBlob(`/staff/prescriptions/${id}/jpeg?page=${page}`),
  viewDentistPrescriptionJpeg: (id, page = 1) =>
    fetchAuthorizedBlob(`/dentist/prescriptions/${id}/jpeg?page=${page}`),
  downloadAdminAnalyticsExport: (format, range = "month", extras = {}) => {
    const search = new URLSearchParams({
      format,
      range,
      ...Object.fromEntries(Object.entries(extras).filter(([, value]) => value)),
    });
    const fallback =
      format === "pdf" ? "DentaSync_General_Analytics.pdf" : "DentaSync_General_Analytics.xlsx";
    return download(`/admin/analytics/export?${search}`, fallback, { silent: true });
  },
};
