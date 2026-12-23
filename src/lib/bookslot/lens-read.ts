import type { timeLens } from "./insights.ts";
export type LensRead = Omit<ReturnType<typeof timeLens>, "gaps"> & {
  gaps: (ReturnType<typeof timeLens>["gaps"][number] & {
    startLabel?: string;
    endLabel?: string;
  })[];
};
