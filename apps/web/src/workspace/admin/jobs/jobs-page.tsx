import { useSuspenseQuery } from "@tanstack/react-query";

import { adminJobsQuery } from "@/src/queries";

import { JobOperations } from "./job-operations";

export function AdminJobsPage() {
  const data = useSuspenseQuery(adminJobsQuery).data;
  return (
    <JobOperations
      initialLastRuns={data.initialLastRuns}
      initialProblems={data.initialProblems}
      initialSummary={data.initialSummary}
      jobKinds={data.jobKinds}
    />
  );
}
