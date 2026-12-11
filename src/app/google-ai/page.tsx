import { Suspense } from "react";
import GoogleAiPerformance from "@/components/GoogleAiPerformance";

export default function GoogleAiPage() {
  return <main className="main-content">
    <Suspense fallback={<p>Loading Google AI Performance…</p>}>
      <GoogleAiPerformance />
    </Suspense>
  </main>;
}
