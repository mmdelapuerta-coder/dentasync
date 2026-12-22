import { useState } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { AuthProvider } from "./auth";
import { LoadingState } from "./components/UI";
import { GlobalLoadingOverlay } from "./components/GlobalLoadingOverlay";
import { PortalLayout } from "./components/PortalLayout";
import { StaffLayout } from "./components/StaffLayout";
import { AdminLayout } from "./components/AdminLayout";
import { DentistLayout } from "./components/DentistLayout";
import { AppointmentsPage } from "./pages/AppointmentsPage";
import { AuthPage } from "./pages/AuthPage";
import { ClinicAssistantPage } from "./pages/ClinicAssistantPage";
import { DashboardPage } from "./pages/DashboardPage";
import { FamilyPage } from "./pages/FamilyPage";
import { NotificationsPage } from "./pages/NotificationsPage";
import { PasswordResetPage } from "./pages/PasswordResetPage";
import { ProfilePage } from "./pages/ProfilePage";
import { QueueDisplayPage } from "./pages/QueueDisplayPage";
import { QueuePage } from "./pages/QueuePage";
import { StaffAppointmentsPage } from "./pages/StaffAppointmentsPage";
import { StaffHmoVerificationPage } from "./pages/StaffHmoVerificationPage";
import { StaffBillingPage } from "./pages/StaffBillingPage";
import { StaffCheckInPage } from "./pages/StaffCheckInPage";
import { StaffDashboardPage } from "./pages/StaffDashboardPage";
import { StaffNotificationsPage } from "./pages/StaffNotificationsPage";
import { StaffPatientsPage } from "./pages/StaffPatientsPage";
import { StaffProfilePage } from "./pages/StaffProfilePage";
import { StaffQueuePage } from "./pages/StaffQueuePage";
import { SupportPage } from "./pages/SupportPage";
import { AdminDashboardPage } from "./pages/AdminDashboardPage";
import { AdminManageUsersPage } from "./pages/AdminManageUsersPage";
import { AdminBranchesPage } from "./pages/AdminBranchesPage";
import { AdminArchivedPage } from "./pages/AdminArchivedPage";
import { AdminPatientRecordsPage } from "./pages/AdminPatientRecordsPage";
import { AdminRfidPage } from "./pages/AdminRfidPage";
import { AdminSchedulePage } from "./pages/AdminSchedulePage";
import { AdminClinicSchedulePage, AdminClinicSlotsRedirect } from "./pages/AdminClinicSchedulePage";
import { AdminAnalyticsPage } from "./pages/AdminAnalyticsPage";
import { AdminAiSettingsPage } from "./pages/AdminAiSettingsPage";
import { AdminSettingsPage } from "./pages/AdminSettingsPage";
import { AdminSyncPage } from "./pages/AdminSyncPage";
import { AdminRecordAccessPage } from "./pages/AdminRecordAccessPage";
import { RecordAccessAuthorizePage } from "./pages/RecordAccessAuthorizePage";
import { AdminAuditPage } from "./pages/AdminAuditPage";
import { AdminNotificationsPage } from "./pages/AdminNotificationsPage";
import { AdminBackupPage } from "./pages/AdminBackupPage";
import { DentistDashboardPage } from "./pages/DentistDashboardPage";
import { DentistQueuePage } from "./pages/DentistQueuePage";
import { DentistAppointmentsPage } from "./pages/DentistAppointmentsPage";
import { DentistRecordsPage } from "./pages/DentistRecordsPage";
import { DentistProfilePage } from "./pages/DentistProfilePage";
import { DentistNotificationsPage } from "./pages/DentistNotificationsPage";
import { DentistPrescriptionsPage } from "./pages/DentistPrescriptionsPage";
import { StaffPrescriptionsPage } from "./pages/StaffPrescriptionsPage";
import { WalkInCheckInPage } from "./pages/WalkInCheckInPage";
import { LegalPage } from "./pages/LegalPage";
import { LandingPage } from "./pages/LandingPage";
import { useAuth } from "./useAuth";

function roleFor(user) {
  return String(user?.role || "").toLowerCase();
}

function WalkInOrLanding() {
  const [searchParams] = useSearchParams();
  const { user, isLoading } = useAuth();
  const walkin = String(searchParams.get("walkin") || searchParams.get("token") || "").trim();
  if (walkin) return <WalkInCheckInPage />;
  if (isLoading) return <LoadingState scope="session" label="Checking your secure session" />;
  return user ? <Navigate to={landingRoute(user)} replace /> : <LandingPage />;
}

function landingRoute(user) {
  if (roleFor(user) === "admin") return "/admin/dashboard";
  if (roleFor(user) === "staff") return "/staff/dashboard";
  if (roleFor(user) === "dentist") return "/dentist/dashboard";
  if (roleFor(user) === "patient") return "/dashboard";
  return "/access-denied";
}

function RequireAuthenticated() {
  const { user, isLoading } = useAuth();
  const location = useLocation();
  if (isLoading) return <LoadingState scope="session" label="Opening your secure clinic session" />;
  if (!user) {
    const next = `${location.pathname}${location.search}`;
    const search = next.startsWith("/") && !next.startsWith("//") ? `?next=${encodeURIComponent(next)}` : "";
    return <Navigate to={`/login${search}`} replace />;
  }
  return <Outlet />;
}

function PatientPortal() {
  const { user } = useAuth();
  const [theme, setTheme] = useState(() => (localStorage.getItem("amethyst_theme") === "dark" ? "dark" : "light"));
  if (roleFor(user) !== "patient") return <Navigate to={landingRoute(user)} replace />;
  return (
    <PortalLayout
      theme={theme}
      onToggleTheme={() => setTheme((current) => (current === "dark" ? "light" : "dark"))}
      onThemeChange={setTheme}
    />
  );
}

function StaffPortal() {
  const { user } = useAuth();
  if (roleFor(user) !== "staff") return <Navigate to={landingRoute(user)} replace />;
  return <StaffLayout />;
}

function AdminPortal() {
  const { user } = useAuth();
  if (roleFor(user) !== "admin") return <Navigate to={landingRoute(user)} replace />;
  return <AdminLayout />;
}

function DentistPortal() {
  const { user } = useAuth();
  if (roleFor(user) !== "dentist") return <Navigate to={landingRoute(user)} replace />;
  return <DentistLayout />;
}

function safeReturnPath(searchParams, user) {
  const next = String(searchParams.get("next") || "").trim();
  if (!next.startsWith("/") || next.startsWith("//")) return null;
  const role = roleFor(user);
  if (role === "patient") return next;
  if (next.startsWith("/record-access/authorize") && (role === "admin" || role === "dentist")) return next;
  return null;
}

function PublicOnly() {
  const { user, isLoading } = useAuth();
  const [searchParams] = useSearchParams();
  if (isLoading) return <LoadingState scope="session" label="Checking your secure session" />;
  if (!user) return <Outlet />;
  return <Navigate to={safeReturnPath(searchParams, user) || landingRoute(user)} replace />;
}

function AccessDeniedPage() {
  const { logout } = useAuth();
  const navigate = useNavigate();
  return (
    <main className="role-access-denied">
      <section className="empty-state empty-state--error">
        <h1>Portal access is unavailable</h1>
        <p>This account does not have access to the selected Amethyst Dental workspace.</p>
        <button className="button button--primary" onClick={() => { logout(); navigate("/login", { replace: true }); }}>
          Return to sign in
        </button>
      </section>
    </main>
  );
}

function PortalRoutes() {
  return (
    <Routes>
      <Route path="/" element={<WalkInOrLanding />} />
      <Route path="/queue-display" element={<QueueDisplayPage />} />
      <Route path="/walk-in-check-in" element={<WalkInCheckInPage />} />
      <Route path="/terms" element={<LegalPage />} />
      <Route path="/privacy" element={<LegalPage />} />
      <Route element={<PublicOnly />}>
        <Route path="/login" element={<AuthPage />} />
        <Route path="/register" element={<AuthPage />} />
        <Route path="/forgot-password" element={<PasswordResetPage mode="request" />} />
        <Route path="/reset-password" element={<PasswordResetPage mode="reset" />} />
        <Route path="/reset-password/:token" element={<PasswordResetPage mode="reset" />} />
      </Route>
      <Route element={<RequireAuthenticated />}>
        <Route element={<PatientPortal />}>
          <Route path="/patient/dashboard" element={<Navigate to="/dashboard" replace />} />
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route path="/appointments" element={<AppointmentsPage />} />
          <Route path="/appointments/book" element={<AppointmentsPage />} />
          <Route path="/queue" element={<QueuePage />} />
          <Route path="/records" element={<Navigate to="/dashboard" replace />} />
          <Route path="/assistant" element={<ClinicAssistantPage />} />
          <Route path="/family" element={<FamilyPage />} />
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/notifications" element={<NotificationsPage />} />
          <Route path="/support" element={<SupportPage />} />
        </Route>
        <Route element={<StaffPortal />}>
          <Route path="/staff" element={<Navigate to="/staff/dashboard" replace />} />
          <Route path="/staff/dashboard" element={<StaffDashboardPage />} />
          <Route path="/staff/check-in" element={<StaffCheckInPage />} />
          <Route path="/staff/check-ins" element={<Navigate to="/staff/check-in" replace />} />
          <Route path="/staff/appointments" element={<StaffAppointmentsPage />} />
          <Route path="/staff/hmo-verification" element={<StaffHmoVerificationPage />} />
          <Route path="/staff/patient-records" element={<StaffPatientsPage />} />
          <Route path="/staff/patient-records/:patientId" element={<StaffPatientsPage />} />
          <Route path="/staff/patients" element={<Navigate to="/staff/patient-records" replace />} />
          <Route path="/staff/queue" element={<StaffQueuePage />} />
          <Route path="/staff/billing" element={<StaffBillingPage />} />
          <Route path="/staff/prescriptions" element={<StaffPrescriptionsPage />} />
          <Route path="/staff/notifications" element={<StaffNotificationsPage />} />
          <Route path="/staff/profile" element={<StaffProfilePage />} />
        </Route>
        <Route element={<AdminPortal />}>
          <Route path="/admin" element={<Navigate to="/admin/dashboard" replace />} />
          <Route path="/admin/dashboard" element={<AdminDashboardPage />} />
          <Route path="/admin/users" element={<AdminManageUsersPage />} />
          <Route path="/admin/branches" element={<AdminBranchesPage />} />
          <Route path="/admin/archived-records" element={<AdminArchivedPage />} />
          <Route path="/admin/patient-records" element={<AdminPatientRecordsPage />} />
          <Route path="/admin/rfid" element={<AdminRfidPage />} />
          <Route path="/admin/schedule" element={<AdminClinicSchedulePage />} />
          <Route path="/admin/schedule/slots" element={<AdminClinicSlotsRedirect />} />
          <Route path="/admin/roster" element={<AdminSchedulePage />} />
          <Route path="/admin/analytics" element={<AdminAnalyticsPage />} />
          <Route path="/admin/ai-settings" element={<AdminAiSettingsPage />} />
          <Route path="/admin/settings" element={<AdminSettingsPage />} />
          <Route path="/admin/sync-data" element={<AdminSyncPage />} />
          <Route path="/admin/record-access" element={<AdminRecordAccessPage />} />
          <Route path="/admin/audit-logs" element={<AdminAuditPage />} />
          <Route path="/admin/patients" element={<Navigate to="/admin/patient-records" replace />} />
          <Route path="/admin/staff" element={<Navigate to="/admin/users" replace />} />
          <Route path="/admin/dentists" element={<Navigate to="/admin/users" replace />} />
          <Route path="/admin/appointments" element={<Navigate to="/admin/schedule" replace />} />
          <Route path="/admin/security" element={<Navigate to="/admin/audit-logs" replace />} />
          <Route path="/admin/sync" element={<Navigate to="/admin/sync-data" replace />} />
          <Route path="/admin/notifications" element={<AdminNotificationsPage />} />
          <Route path="/admin/backup" element={<AdminBackupPage />} />
          <Route path="/admin/profile" element={<Navigate to="/admin/dashboard" replace />} />
        </Route>
        <Route element={<DentistPortal />}>
          <Route path="/dentist" element={<Navigate to="/dentist/dashboard" replace />} />
          <Route path="/dentist/dashboard" element={<DentistDashboardPage />} />
          <Route path="/dentist/queue" element={<DentistQueuePage />} />
          <Route path="/dentist/appointments" element={<DentistAppointmentsPage />} />
          <Route path="/dentist/patient-records" element={<DentistRecordsPage />} />
          <Route path="/dentist/patient-records/:patientId" element={<DentistRecordsPage />} />
          <Route path="/dentist/prescriptions" element={<DentistPrescriptionsPage />} />
          <Route path="/dentist/notifications" element={<DentistNotificationsPage />} />
          <Route path="/dentist/profile" element={<DentistProfilePage />} />
        </Route>
        <Route path="/record-access/authorize" element={<RecordAccessAuthorizePage />} />
        <Route path="/access-denied" element={<AccessDeniedPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/login" replace />} />
    </Routes>
  );
}

function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <PortalRoutes />
        <GlobalLoadingOverlay />
      </BrowserRouter>
    </AuthProvider>
  );
}

export default App;
