import { Suspense } from "react";
import { CardSkeleton } from "@/shared/components/Loading";
import ProviderLimits from "../usage/components/ProviderLimits";
import QuotaLogCard from "./QuotaLogCard";

export default function QuotaPage() {
  return (
    <Suspense fallback={<CardSkeleton />}>
      <div className="space-y-6">
        <ProviderLimits />
        <QuotaLogCard />
      </div>
    </Suspense>
  );
}
