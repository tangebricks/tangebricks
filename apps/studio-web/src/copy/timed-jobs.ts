// Story 14.54: the words around the list of timed jobs a deploy, a rollback or a move would start. What each job does is
// the server's own sentence, the same one an agent and an approver read.
export const TIMED_JOBS_COPY = {
  titles: {
    deploy: "This deploy starts timed jobs of the app",
    rollback: "This rollback starts timed jobs of the app",
    move: "This move starts timed jobs of the app",
  },
  intro: (where: string) => `As far as Studio knows, they have not run in ${where} so far. From now on they run by themselves:`,
  label: (where: string) => `Start these timed jobs in ${where}`,
  approval: "Approving also starts these timed jobs of the app.",
  reason: "Read and confirm the timed jobs first",
  cronTriggers: (n: number) => `${n === 1 ? "This environment uses 1" : `This environment uses ${n}`} of the 5 Cron Triggers a free Cloudflare account has.`,
} as const;
