import { toast } from "sonner";
import { useDemo } from "./provider";
import type { Appointment, DemoState, Result } from "@/lib/bookslot";
import type { AppointmentChange } from "@/lib/bookslot/commands";

/** Keeps demo rules and canonical server writes behind the same provider boundary. */
export function useAppointmentMutation() {
  const demo = useDemo();
  return async (
    appointment: Appointment,
    change: AppointmentChange,
    action: (state: DemoState, now: number) => Result,
    success: string,
  ): Promise<Result> => {
    const gateway = demo.persistentWorkspace;
    if (!gateway) return demo.run(action, { success });
    if (!gateway.canWrite || !gateway.command || !appointment.serverId || !appointment.version)
      return { state: demo, error: "You do not have permission to change this appointment." };
    const result = await gateway.command({
      ...change,
      appointmentId: appointment.serverId,
      expectedVersion: appointment.version,
    });
    if (result.error) {
      toast.error(result.error);
      return { state: demo, error: result.error };
    }
    if (!result.result)
      return { state: demo, error: "The workspace changed before the save could be confirmed." };
    toast.success(success);
    return { state: demo, id: appointment.id };
  };
}
