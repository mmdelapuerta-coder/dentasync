import { useCallback, useEffect, useState } from "react";
import { CalendarDays, HeartPulse, Plus, Search, Eye, ShieldCheck, UserRound } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { DentalChart } from "../components/DentalChart";
import {
  PatientRecordCardsBack,
  PatientRecordField,
  PatientRecordIdentity,
  PatientRecordSectionNav,
  PatientRecordSectionSelect,
  hmoCoverageLabel,
} from "../components/PatientRecordCards";
import { PatientRegistryPicker } from "../components/PatientRegistryPicker";
import { EmptyState, ErrorState, LoadingState } from "../components/UI";
import { StaffModal, StaffStatusBadge } from "../components/StaffUI";
import { useStaffUi } from "../components/StaffLayout";
import { formatDentistDate } from "../dentistUtils";
import { displayDateOfBirth, displaySex } from "../patientDemographics";
import { PrescriptionsPanel } from "../components/PrescriptionsPanel";

const emptyForm = {
  firstName: "",
  lastName: "",
  email: "",
  phone: "",
  dateOfBirth: "",
  gender: "",
  address: "",
  emergencyContact: "",
  medicalDentalNotes: "",
};

function formatMoney(value) {
  return `₱${Number(value || 0).toFixed(2)}`;
}

function listValue(value) {
  const text = value == null ? "" : String(value).trim();
  return text || "—";
}

function isProfileLocked(patient) {
  return Boolean(patient?.profileLocked || patient?.accountLinked || patient?.linkedUserId);
}

function recordStatus(patient) {
  if (patient?.accountLinked || patient?.linkedUserId || patient?.accountStatus === "linked_account") {
    return "linked_account";
  }
  return "clinical_record";
}

function treatmentBalance(treatment) {
  if (treatment?.balance != null && Number.isFinite(Number(treatment.balance))) {
    return Number(treatment.balance);
  }
  return Math.round((Number(treatment?.amountCharged || 0) - Number(treatment?.amountPaid || 0)) * 100) / 100;
}

function nextAppointmentLabel(patient, fallbackAppointment) {
  const next =
    fallbackAppointment ||
    (patient?.nextAppointmentDate
      ? { date: patient.nextAppointmentDate, time: patient.nextAppointmentTime }
      : null);
  if (!next?.date) return "—";
  const dateLabel = formatDentistDate(next.date);
  const time = next.time || next.appointmentTime;
  return time ? `${dateLabel} ${String(time).slice(0, 5)}` : dateLabel;
}

function appointmentDate(appointment) {
  return appointment?.date || appointment?.appointmentDate || appointment?.appointment_date || null;
}

function appointmentTime(appointment) {
  return appointment?.time || appointment?.appointmentTime || appointment?.appointment_time || "";
}

function formatAppointmentTime(value) {
  if (!value) return "—";
  const match = String(value).match(/^(\d{1,2}):(\d{2})/);
  if (!match) return String(value);
  const hours = Number(match[1]);
  const minutes = match[2];
  return `${hours % 12 || 12}:${minutes} ${hours >= 12 ? "PM" : "AM"}`;
}

function paymentStatus(amountCharged, amountPaid) {
  if (amountPaid <= 0) return "pending";
  if (amountPaid >= amountCharged) return "paid";
  return "partially_paid";
}

export function StaffPatientsPage() {
  const { pushToast } = useStaffUi();
  const [searchParams, setSearchParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [applied, setApplied] = useState("");
  const [patients, setPatients] = useState(null);
  const [detail, setDetail] = useState(null);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [paymentDrafts, setPaymentDrafts] = useState({});
  const [nextApptDate, setNextApptDate] = useState("");
  const [nextApptTime, setNextApptTime] = useState("");
  const [recordSection, setRecordSection] = useState(null);

  const load = useCallback(async () => {
    try {
      const response = await api.getStaffPatients(applied);
      setPatients(response.patients || []);
      setError("");
    } catch (loadError) {
      setError(loadError.message);
    }
  }, [applied]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    function onBranchChange() {
      setPatients([]);
      setDetail(null);
      setRecordSection(null);
      load();
    }
    window.addEventListener("dentasync-branch-change", onBranchChange);
    return () => window.removeEventListener("dentasync-branch-change", onBranchChange);
  }, [load]);

  useEffect(() => {
    const focusId = searchParams.get("focus");
    if (!focusId) return;
    (async () => {
      try {
        const response = await api.getStaffPatient(focusId);
        if (response?.patient) {
          setDetail(response.patient);
          setRecordSection(null);
          seedStaffManagedFields(response.patient);
        }
      } catch (viewError) {
        pushToast(viewError.message, "error");
      } finally {
        const next = new URLSearchParams(searchParams);
        next.delete("focus");
        setSearchParams(next, { replace: true });
      }
    })();
  }, [searchParams, setSearchParams, pushToast]);

  function seedStaffManagedFields(patient) {
    const drafts = {};
    for (const treatment of patient.treatments || []) {
      drafts[treatment.id] = String(treatment.amountPaid ?? "");
    }
    setPaymentDrafts(drafts);
    setNextApptDate(
      patient.nextAppointmentDate ? String(patient.nextAppointmentDate).slice(0, 10) : ""
    );
    setNextApptTime(
      patient.nextAppointmentTime ? String(patient.nextAppointmentTime).slice(0, 5) : ""
    );
  }

  async function openDetail(patientId) {
    setBusy(`view-${patientId}`);
    try {
      const response = await api.getStaffPatient(patientId);
      setDetail(response.patient);
      setRecordSection(null);
      seedStaffManagedFields(response.patient);
    } catch (viewError) {
      pushToast(viewError.message, "error");
    } finally {
      setBusy("");
    }
  }

  function openCreate() {
    setForm(emptyForm);
    setFormOpen(true);
  }

  async function savePatient(event) {
    event.preventDefault();
    setBusy("save");
    try {
      await api.createStaffPatient(form);
      pushToast("Walk-in patient record created (no login account).");
      setFormOpen(false);
      setForm(emptyForm);
      await load();
    } catch (saveError) {
      pushToast(saveError.message, "error");
    } finally {
      setBusy("");
    }
  }

  async function refreshDetail() {
    const refreshed = await api.getStaffPatient(detail.id);
    setDetail(refreshed.patient);
    seedStaffManagedFields(refreshed.patient);
    await load();
  }

  async function saveAppointment(event) {
    event.preventDefault();
    if (!detail?.id) return;
    setBusy("appointment");
    try {
      await api.updateStaffPatient(detail.id, {
        nextAppointmentDate: nextApptDate || null,
        nextAppointmentTime: nextApptTime || null,
      });
      pushToast("Appointment saved to the shared patient record.");
      await refreshDetail();
    } catch (saveError) {
      pushToast(saveError.message, "error");
    } finally {
      setBusy("");
    }
  }

  async function savePayments(event) {
    event.preventDefault();
    if (!detail?.id) return;
    setBusy("payment");
    try {
      for (const treatment of detail.treatments || []) {
        const draft = paymentDrafts[treatment.id];
        if (draft === undefined || draft === "") continue;
        const nextPaid = Number(draft);
        if (!Number.isFinite(nextPaid) || nextPaid < 0) {
          throw new Error(`Amount paid for ${treatment.treatment || "treatment"} must be a valid amount.`);
        }
        if (Number(treatment.amountPaid || 0) === nextPaid) continue;
        await api.updateStaffPatientTreatmentPayment(detail.id, treatment.id, {
          amountPaid: nextPaid,
        });
      }
      pushToast("Amount paid saved to the shared patient record.");
      await refreshDetail();
    } catch (saveError) {
      pushToast(saveError.message, "error");
    } finally {
      setBusy("");
    }
  }

  if (error && !patients) return <ErrorState message={error} onRetry={load} />;
  if (!patients) return <LoadingState label="Loading patient records…" />;

  const treatments = detail?.treatments || [];
  const totalCharged = treatments.reduce(
    (sum, treatment) => sum + Number(treatment.amountCharged || 0),
    0
  );
  const totalPaid = treatments.reduce(
    (sum, treatment) => sum + Number(treatment.amountPaid || 0),
    0
  );
  const totalBalance = Math.max(0, totalCharged - totalPaid);
  const currentAppointment =
    (detail?.appointments || []).find((appointment) =>
      ["confirmed", "scheduled", "checked_in", "waiting", "preparing", "dentist"].includes(
        String(appointment.status || "").toLowerCase()
      )
    ) ||
    detail?.appointments?.[0] ||
    null;

  return (
    <div className={`staff-page${detail ? " staff-patient-record-page" : ""}`}>
      {error ? <p className="inline-alert inline-alert--error">{error}</p> : null}

      {detail ? null : <section className="staff-panel">
        <div className="staff-panel__heading">
          <div>
            <span className="eyebrow">Clinical registry</span>
            <h2>Patient Records</h2>
            <p className="muted">Patients with a booked appointment at your assigned branch.</p>
          </div>
          <button className="button button--primary" onClick={openCreate}>
            <Plus size={16} /> Register Walk-in Patient
          </button>
        </div>

        <form
          className="admin-toolbar"
          onSubmit={(event) => {
            event.preventDefault();
            setApplied(search);
          }}
        >
          <label className="admin-search">
            <Search size={17} />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search patient by name, ID, phone, or keyword"
            />
          </label>
          <button className="button button--secondary button--compact">Search</button>
        </form>

        {patients.length ? (
          <>
          <PatientRegistryPicker
            items={patients}
            onView={(item) => openDetail(item.id)}
          />
          <div className="staff-table-wrap patient-registry-table">
            <table className="staff-table staff-table--patient-list">
              <thead>
                <tr>
                  <th>Patient ID</th>
                  <th>Patient Name</th>
                  <th>Sex</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {patients.map((patient) => (
                  <tr key={patient.id}>
                    <td>
                      <code>{listValue(patient.patientId || patient.recordCode || patient.id)}</code>
                    </td>
                    <td>
                      <strong>{listValue(patient.fullName || patient.patientName)}</strong>
                    </td>
                    <td>{displaySex(patient.gender || patient.profile?.gender)}</td>
                    <td>
                      <div className="staff-row-actions">
                        <button
                          className="button button--secondary button--compact"
                          onClick={() => openDetail(patient.id)}
                          disabled={Boolean(busy)}
                        >
                          <Eye size={14} /> View
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          </>
        ) : (
          <EmptyState
            title="No patient records found"
            detail="Add a walk-in clinical patient record or adjust your search."
          />
        )}
      </section>}

      {formOpen && !detail ? (
        <StaffModal title="Register walk-in patient (no login account)" onClose={() => setFormOpen(false)} wide>
          <p className="muted-copy">
            Use this for patients without a portal account. Account-linked patients sync Name, Sex,
            Age, Birthdate, and Phone from their verified profile automatically.
          </p>
          <form className="admin-form" onSubmit={savePatient}>
            <div className="field-grid field-grid--two">
              <label className="field">
                <span>First name</span>
                <input
                  required
                  value={form.firstName}
                  onChange={(e) => setForm((c) => ({ ...c, firstName: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>Last name</span>
                <input
                  required
                  value={form.lastName}
                  onChange={(e) => setForm((c) => ({ ...c, lastName: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>Email</span>
                <input
                  type="email"
                  value={form.email}
                  onChange={(e) => setForm((c) => ({ ...c, email: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>Phone</span>
                <input
                  value={form.phone}
                  onChange={(e) => setForm((c) => ({ ...c, phone: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>Date of birth</span>
                <input
                  type="date"
                  value={form.dateOfBirth}
                  onChange={(e) => setForm((c) => ({ ...c, dateOfBirth: e.target.value }))}
                />
              </label>
              <label className="field">
                <span>Sex / Gender</span>
                <input
                  value={form.gender}
                  onChange={(e) => setForm((c) => ({ ...c, gender: e.target.value }))}
                />
              </label>
              <label className="field field--full">
                <span>Address</span>
                <input
                  value={form.address}
                  onChange={(e) => setForm((c) => ({ ...c, address: e.target.value }))}
                />
              </label>
              <label className="field field--full">
                <span>Notes</span>
                <textarea
                  rows="3"
                  value={form.medicalDentalNotes}
                  onChange={(e) => setForm((c) => ({ ...c, medicalDentalNotes: e.target.value }))}
                />
              </label>
            </div>
            <button className="button button--primary" disabled={Boolean(busy)}>
              {busy === "save" ? "Saving…" : "Create patient record"}
            </button>
          </form>
        </StaffModal>
      ) : null}

      {detail ? (
        <div className="dentist-patient-record">
          <PatientRecordIdentity
            onBack={() => {
              setDetail(null);
              setRecordSection(null);
            }}
            name={detail.fullName || detail.patientName}
            patientId={detail.patientId || detail.recordCode || detail.id}
          >
            <div className="dentist-record-identity__actions">
              <StaffStatusBadge status={recordStatus(detail)} />
            </div>
            <PatientRecordSectionSelect value={recordSection} onChange={setRecordSection} />
          </PatientRecordIdentity>

          {!recordSection ? (
            <PatientRecordSectionNav onSelect={setRecordSection} />
          ) : (
            <PatientRecordCardsBack onClick={() => setRecordSection(null)} />
          )}

          {recordSection === "personal" ? (
            <section className="glass-card profile-section">
              <div className="card-heading">
                <div>
                  <span className="eyebrow">About the patient</span>
                  <h2>Personal Information</h2>
                </div>
                <UserRound className="card-heading__icon" size={21} />
              </div>
              <div className="field-grid field-grid--two">
                <PatientRecordField label="Full name">{detail.fullName || detail.patientName}</PatientRecordField>
                <PatientRecordField label="Patient ID">
                  {detail.patientId || detail.recordCode || detail.id}
                </PatientRecordField>
                <PatientRecordField label="Age">
                  {detail.age != null && detail.age !== "" ? detail.age : "—"}
                </PatientRecordField>
                <PatientRecordField label="Sex">{displaySex(detail.gender || detail.profile?.gender)}</PatientRecordField>
                <PatientRecordField label="Date of birth">
                  {displayDateOfBirth(detail.dateOfBirth || detail.profile?.date_of_birth)}
                </PatientRecordField>
                <PatientRecordField label="Patient category">{detail.patientCategory}</PatientRecordField>
                <PatientRecordField label="Email address">{detail.email}</PatientRecordField>
                <PatientRecordField label="Mobile number">{detail.phone}</PatientRecordField>
                <PatientRecordField label="Record type">
                  {isProfileLocked(detail) ? "Linked account (profile synced)" : "Walk-in clinical record"}
                </PatientRecordField>
                <PatientRecordField label="Next appointment">{nextAppointmentLabel(detail)}</PatientRecordField>
              </div>
              {!isProfileLocked(detail) ? (
                <p className="muted-copy">
                  Walk-in clinical record. Basic patient information remains read-only for Staff.
                </p>
              ) : null}
            </section>
          ) : null}

          {recordSection === "emergency" ? (
            <section className="glass-card profile-section">
              <div className="card-heading">
                <div>
                  <span className="eyebrow">For peace of mind</span>
                  <h2>Emergency Contact</h2>
                </div>
                <ShieldCheck className="card-heading__icon" size={21} />
              </div>
              <div className="field-grid field-grid--three">
                <PatientRecordField label="Contact name">
                  {detail.emergencyContactName?.trim() || detail.profile?.emergency_contact_name?.trim()}
                </PatientRecordField>
                <PatientRecordField label="Relationship">
                  {detail.emergencyContactRelationship?.trim() ||
                    detail.profile?.emergency_contact_relationship?.trim()}
                </PatientRecordField>
                <PatientRecordField label="Mobile number">
                  {detail.emergencyContactPhone?.trim() || detail.profile?.emergency_contact_phone?.trim()}
                </PatientRecordField>
              </div>
            </section>
          ) : null}

          {recordSection === "clinical" ? (
            <>
              <section className="glass-card profile-section">
                <div className="card-heading">
                  <div>
                    <span className="eyebrow">Shared securely with the care team</span>
                    <h2>Clinical Information</h2>
                  </div>
                  <HeartPulse className="card-heading__icon" size={21} />
                </div>
                <div className="field-grid field-grid--two">
                  <PatientRecordField label="Allergies" warning>
                    {detail.allergies?.trim() || detail.profile?.allergies?.trim()}
                  </PatientRecordField>
                  <PatientRecordField label="Existing conditions">
                    {detail.existingConditions?.trim() || detail.profile?.existing_conditions?.trim()}
                  </PatientRecordField>
                  <PatientRecordField label="Current medications">
                    {detail.currentMedications?.trim() || detail.profile?.current_medications?.trim()}
                  </PatientRecordField>
                  <PatientRecordField label="Dental concerns">
                    {detail.dentalConcerns?.trim() || detail.profile?.dental_concerns?.trim()}
                  </PatientRecordField>
                </div>
              </section>

              <PrescriptionsPanel role="staff" patientId={detail.id} />

              <DentalChart
                patientId={detail.id}
                patientCategory={detail.patientCategory}
                patientAge={detail.age}
                readOnly
                loadChartApi={api.getStaffDentalChart}
              />

              {detail.currentVisit?.procedures?.length ? (
                <section className="glass-card profile-section treatment-record">
                  <div className="treatment-record__header">
                    <div>
                      <span className="eyebrow">Current visit</span>
                      <h2>Today&apos;s Procedures</h2>
                    </div>
                    <span className="staff-readonly-badge">View only</span>
                  </div>
                  <ol className="visit-procedure-list">
                    {detail.currentVisit.procedures.map((procedure, index) => (
                      <li key={procedure.id || index}>
                        <strong>
                          {index + 1}. {procedure.treatment || procedure.name}
                        </strong>
                        <span>Tooth: {procedure.toothNumber ? `#${procedure.toothNumber}` : "—"}</span>
                        <span>
                          Status:{" "}
                          {String(procedure.status || "").toLowerCase() === "planned"
                            ? "Pending"
                            : String(procedure.status || "").toLowerCase() === "in_progress"
                              ? "In Treatment"
                              : String(procedure.status || "").replaceAll("_", " ")}
                        </span>
                      </li>
                    ))}
                  </ol>
                </section>
              ) : null}

              <section className="glass-card profile-section treatment-record">
                <div className="treatment-record__header">
                  <div>
                    <span className="eyebrow">Shared patient dental record</span>
                    <h2>Dental Treatment History</h2>
                  </div>
                  <span className="staff-readonly-badge">Clinical fields read only</span>
                </div>
                <p className="muted-copy">
                  Amount Paid stays in this table. Staff update payments below; clinical rows are
                  dentist-owned.
                </p>
                <div className="treatment-record__table-wrap">
                  {treatments.length ? (
                    <table className="treatment-record__table">
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Tooth</th>
                          <th>Procedure</th>
                          <th>Status</th>
                          <th>Diagnosis</th>
                          <th>Dentist</th>
                          <th>Amount Charged</th>
                          <th>Amount Paid</th>
                          <th>Balance</th>
                          <th>Next Appointment</th>
                        </tr>
                      </thead>
                      <tbody>
                        {treatments.map((treatment) => (
                          <tr key={treatment.id}>
                            <td data-label="Date">{formatDentistDate(treatment.date || treatment.treatmentDate)}</td>
                            <td data-label="Tooth">{treatment.toothNumber ? `#${treatment.toothNumber}` : "—"}</td>
                            <td data-label="Procedure">{treatment.treatment || treatment.name || "—"}</td>
                            <td data-label="Status">
                              {String(treatment.status || "").toLowerCase() === "planned"
                                ? "Pending"
                                : treatment.status
                                  ? String(treatment.status).replaceAll("_", " ")
                                  : "—"}
                            </td>
                            <td data-label="Diagnosis">{treatment.diagnosis || treatment.diagnosisNotes || "—"}</td>
                            <td data-label="Dentist">{treatment.dentist || "—"}</td>
                            <td data-label="Amount Charged">{formatMoney(treatment.amountCharged)}</td>
                            <td data-label="Amount Paid">{formatMoney(treatment.amountPaid)}</td>
                            <td data-label="Balance">{formatMoney(treatmentBalance(treatment))}</td>
                            <td data-label="Next Appointment">{nextAppointmentLabel(detail, treatment.nextAppointment)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <p className="muted-copy">No treatments on file yet.</p>
                  )}
                </div>
              </section>

              <section className="glass-card profile-section">
                <div className="card-heading">
                  <div>
                    <span className="eyebrow">Staff-managed</span>
                    <h2>Appointment</h2>
                  </div>
                </div>
                <div className="field-grid field-grid--two">
                  <PatientRecordField label="Current appointment">
                    {appointmentDate(currentAppointment)
                      ? `${formatDentistDate(appointmentDate(currentAppointment))} ${formatAppointmentTime(appointmentTime(currentAppointment))}`
                      : "No current appointment"}
                  </PatientRecordField>
                  <PatientRecordField label="Next appointment">{nextAppointmentLabel(detail)}</PatientRecordField>
                </div>
                <form className="dentist-form" onSubmit={saveAppointment}>
                  <div className="field-grid field-grid--two">
                    <label className="field">
                      <span>Next appointment date</span>
                      <input
                        type="date"
                        value={nextApptDate}
                        onChange={(event) => setNextApptDate(event.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span>Next appointment time</span>
                      <input
                        type="time"
                        value={nextApptTime}
                        onChange={(event) => setNextApptTime(event.target.value)}
                      />
                    </label>
                  </div>
                  <div className="dentist-form__actions">
                    <button className="button button--primary" disabled={Boolean(busy)}>
                      {busy === "appointment" ? "Saving Appointment…" : "Save Appointment"}
                    </button>
                  </div>
                </form>
              </section>

              <section className="glass-card profile-section">
                <div className="card-heading">
                  <div>
                    <span className="eyebrow">Staff-managed</span>
                    <h2>Payment</h2>
                  </div>
                </div>
                <div className="field-grid field-grid--two">
                  <PatientRecordField label="Treatment cost">{formatMoney(totalCharged)}</PatientRecordField>
                  <PatientRecordField label="Amount paid">{formatMoney(totalPaid)}</PatientRecordField>
                  <PatientRecordField label="Balance">{formatMoney(totalBalance)}</PatientRecordField>
                  <div className="field">
                    <span>Payment status</span>
                    <p className="field-readonly">
                      <StaffStatusBadge status={paymentStatus(totalCharged, totalPaid)} />
                    </p>
                  </div>
                </div>
                <form className="dentist-form" onSubmit={savePayments}>
                  {treatments.length ? (
                    <div className="staff-payment-list">
                      {treatments.map((treatment) => (
                        <label className="staff-payment-line" key={`pay-${treatment.id}`}>
                          <span>
                            <strong>{treatment.treatment || treatment.name || "Treatment"}</strong>
                            <small>
                              {treatment.toothNumber ? `Tooth #${treatment.toothNumber} · ` : ""}
                              Cost {formatMoney(treatment.amountCharged)}
                            </small>
                          </span>
                          <span className="staff-money-input">
                            <small>Amount paid</small>
                            <span>
                              ₱
                              <input
                                type="number"
                                min="0"
                                step="0.01"
                                value={paymentDrafts[treatment.id] ?? ""}
                                onChange={(event) =>
                                  setPaymentDrafts((current) => ({
                                    ...current,
                                    [treatment.id]: event.target.value,
                                  }))
                                }
                              />
                            </span>
                          </span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <p className="muted-copy">A dentist treatment is required before recording a payment.</p>
                  )}
                  <div className="dentist-form__actions">
                    <button
                      className="button button--primary"
                      disabled={Boolean(busy) || !treatments.length}
                    >
                      {busy === "payment" ? "Saving Payment…" : "Save Payment"}
                    </button>
                  </div>
                </form>
                <p className="muted-copy">
                  Clinical data is read-only. Staff controls are limited to appointment and payment
                  handling.
                </p>
              </section>
            </>
          ) : null}

          {recordSection === "coverage" ? (
            <section className="glass-card profile-section">
              <div className="card-heading">
                <div>
                  <span className="eyebrow">Coverage and Wellness</span>
                  <h2>HMO verification</h2>
                </div>
                <CalendarDays className="card-heading__icon" size={21} />
              </div>
              <div className={`verification-status${detail.hmoStatus === "verified" ? "" : " is-pending"}`}>
                <ShieldCheck size={18} />
                <div>
                  <strong>{hmoCoverageLabel(detail)}</strong>
                  <small>
                    {detail.hmoVerifiedAt
                      ? `Verified ${formatDentistDate(detail.hmoVerifiedAt)}`
                      : "Coverage shown for this staff branch only."}
                  </small>
                </div>
              </div>
              <div className="field-grid field-grid--two" style={{ marginTop: "1rem" }}>
                <PatientRecordField label="HMO provider">{detail.hmoProvider}</PatientRecordField>
                <PatientRecordField label="Coverage status">
                  {(detail.hmoStatus || "not_enrolled").replaceAll("_", " ")}
                </PatientRecordField>
                <PatientRecordField label="Staff verification">
                  {(detail.staffVerificationStatus || "pending").replaceAll("_", " ")}
                </PatientRecordField>
                <PatientRecordField label="Wellness notes">
                  {detail.wellness?.clinicalNotes || detail.notes}
                </PatientRecordField>
              </div>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
