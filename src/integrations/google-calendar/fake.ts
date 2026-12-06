// An in-memory calendar for tests and the demo. Same slot rules and idempotency as the real one:
// a key that already booked returns the same appointment; an overlapping booking is refused.
import { freeSlots, type Busy, type SlotRules } from "../../appointments/slots.ts";
import { patientKey } from "../../appointments/actions.ts";
import {
  PermanentAppointmentError,
  TransientAppointmentError,
  type Appointment,
  type AppointmentProvider,
  type Slot,
} from "../../core/types.ts";

export class FakeCalendar implements AppointmentProvider {
  readonly events = new Map<string, Appointment>();
  readonly calls: { op: string; key?: string }[] = [];
  private readonly byKey = new Map<string, string>();
  private next = 1;
  // down: every call fails as an outage would.
  down = false;

  constructor(private readonly rules: SlotRules) {}

  // An appointment made outside the assistant (e.g. by reception), or a blocked time.
  add(a: Omit<Appointment, "id"> & { id?: string }): Appointment {
    const appointment = { ...a, id: a.id ?? `evt${this.next++}`, patientHandle: patientKey(a.patientHandle) };
    this.events.set(appointment.id, appointment);
    return appointment;
  }

  private check(op: string, key?: string) {
    this.calls.push({ op, key });
    if (this.down) throw new TransientAppointmentError("calendar is down");
  }

  private busy(except?: string): Map<string, Busy[]> {
    const busy = new Map<string, Busy[]>();
    for (const e of this.events.values()) {
      if (e.id === except) continue;
      busy.set(e.doctorId, [...(busy.get(e.doctorId) ?? []), { start: e.start, end: e.end }]);
    }
    return busy;
  }

  private free(slot: Slot, except?: string): boolean {
    return freeSlots(this.rules, this.busy(except), new Date(slot.start), new Date(Date.parse(slot.start) + 1), slot.doctorId).some(
      (s) => s.start === slot.start,
    );
  }

  async listSlots(input: { from: Date; to: Date; doctorId?: string | null }): Promise<Slot[]> {
    this.check("listSlots");
    return freeSlots(this.rules, this.busy(), input.from, input.to, input.doctorId);
  }

  async book(input: { slot: Slot; patientHandle: string; patientName: string | null; idempotencyKey: string }): Promise<Appointment> {
    this.check("book", input.idempotencyKey);
    const existing = this.byKey.get(input.idempotencyKey);
    if (existing && this.events.has(existing)) return this.events.get(existing)!;
    if (!this.free(input.slot)) throw new PermanentAppointmentError("That time is already booked.", "slot_taken");
    const appointment = this.add({ ...input.slot, patientHandle: input.patientHandle, patientName: input.patientName });
    this.byKey.set(input.idempotencyKey, appointment.id);
    return appointment;
  }

  async reschedule(input: { appointment: Appointment; slot: Slot; idempotencyKey: string }): Promise<Appointment> {
    this.check("reschedule", input.idempotencyKey);
    const current = this.events.get(input.appointment.id);
    if (!current) throw new PermanentAppointmentError("No such appointment.", "not_found");
    if (current.start === input.slot.start && current.doctorId === input.slot.doctorId) return current;
    if (!this.free(input.slot, current.id)) throw new PermanentAppointmentError("That time is already booked.", "slot_taken");
    const moved = { ...current, ...input.slot };
    this.events.set(moved.id, moved);
    return moved;
  }

  async cancel(input: { appointment: Appointment; idempotencyKey: string }): Promise<void> {
    this.check("cancel", input.idempotencyKey);
    this.events.delete(input.appointment.id);
  }

  async findByPatient(input: { patientHandle: string; from: Date }): Promise<Appointment[]> {
    this.check("findByPatient");
    const key = patientKey(input.patientHandle);
    return [...this.events.values()]
      .filter((e) => e.patientHandle === key && Date.parse(e.start) >= input.from.getTime())
      .sort((a, b) => a.start.localeCompare(b.start));
  }

  async ping(): Promise<void> {
    this.check("ping");
  }
}
