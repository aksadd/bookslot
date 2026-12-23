import { toast } from "sonner";
import { useDemo } from "./provider";
import type { DemoState, Result } from "@/lib/bookslot";
import type { ResourceCommandInput } from "@/lib/bookslot/workspace-commands";

export function useResourceMutation() {
  const demo = useDemo();
  return async (
    input: ResourceCommandInput,
    action: (state: DemoState, now: number) => Result,
    success: string,
  ): Promise<Result> => {
    const gateway = demo.persistentWorkspace;
    if (!gateway) return demo.run(action, { success });
    if (!gateway.canManage || !gateway.command)
      return { state: demo, error: "You do not have permission to change these settings." };
    const result = await gateway.command(input);
    if (result.error) {
      toast.error(result.error);
      return { state: demo, error: result.error };
    }
    if (!result.result)
      return { state: demo, error: "The workspace changed before the save could be confirmed." };
    toast.success(success);
    if ("warnings" in result.result)
      for (const warning of result.result.warnings) toast.warning(warning);
    return { state: demo };
  };
}
