import type { ActivityKind, Status } from "../lib/bookslot/types.ts";
export function historyLabel(
  action: string,
  metadata: { status?: Status } = {},
): { kind: ActivityKind; text: string } {
  const labels: Record<string, { kind: ActivityKind; text: string }> = {
    created: { kind: "created", text: "Appointment booked" },
    "customer.cancel": { kind: "status", text: "Cancelled by the customer" },
    "customer.reschedule": { kind: "rescheduled", text: "Rescheduled by the customer" },
    "appointment.create": { kind: "created", text: "Booked by staff" },
    "appointment.notes": { kind: "note", text: "Internal note updated" },
    "appointment.reschedule": { kind: "rescheduled", text: "Appointment rescheduled" },
    "appointment.status": {
      kind: "status",
      text: metadata.status ? `Status changed to ${metadata.status}` : "Appointment status changed",
    },
    "appointment.reconfirm": {
      kind: "reconfirmed",
      text: "Customer confirmation recorded by staff",
    },
    "appointment.verify": { kind: "verification", text: "Verification recorded manually by staff" },
    "appointment.attendance": { kind: "correction", text: "Attendance record corrected by staff" },
  };
  return labels[action] || { kind: "note", text: "Appointment updated" };
}
