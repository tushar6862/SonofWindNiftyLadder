import { useState } from "react";
import type { IndexName } from "@/pages/Dashboard";
import { apiFetch } from "@/lib/backend";
import { toast } from "@/hooks/use-toast";
import FlipPanel from "@/components/FlipPanel";
import StandardVwapPanel from "@/components/StandardVwapPanel";
import { bumpPositionsRefresh } from "@/lib/ixPortfolio";

export default function OptionsChain({ index }: { index: IndexName }) {
  const [tab, setTab] = useState<"flip" | "vwap">("flip");
  const [exitBusy, setExitBusy] = useState(false);
  const [exitSelected, setExitSelected] = useState<25 | 50 | 75 | 100 | null>(null);

  const exitOpenPositions = async (percent: 25 | 50 | 75 | 100) => {
    if (exitBusy) return;
    setExitBusy(true);
    setExitSelected(percent);
    const t0 = toast({
      title: "Exit request",
      description: percent === 100 ? "Exiting ALL open positions…" : `Exiting ${percent}% of all open positions…`,
    });
    window.setTimeout(() => t0.dismiss(), 2000);
    try {
      await apiFetch("/api/ix/exit_open_positions", {
        method: "POST",
        body: JSON.stringify({ percent }),
      });
      bumpPositionsRefresh();
      const t1 = toast({
        title: "Exit sent",
        description: percent === 100 ? "Exit ALL order(s) placed." : `Exit ${percent}% order(s) placed.`,
      });
      window.setTimeout(() => t1.dismiss(), 2000);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const tErr = toast({
        title: "Exit failed",
        description: msg,
        variant: "destructive",
      });
      window.setTimeout(() => tErr.dismiss(), 2000);
      throw e;
    } finally {
      setExitBusy(false);
      window.setTimeout(() => {
        setExitSelected(null);
      }, 1200);
    }
  };

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0 w-full h-full overflow-hidden sow-glass-shell border-l border-border/50">
      <div className="sow-glass-tabs shrink-0">
        <button
          type="button"
          className={`sow-glass-tab${tab === "flip" ? " sow-glass-tab--active" : ""}`}
          onClick={() => setTab("flip")}
        >
          Flip
        </button>
        <button
          type="button"
          className={`sow-glass-tab${tab === "vwap" ? " sow-glass-tab--active" : ""}`}
          onClick={() => setTab("vwap")}
        >
          Nifty Standard VWAP
        </button>
      </div>

      <div className={tab === "flip" ? "flex flex-1 min-h-0 flex-col overflow-hidden" : "hidden"}>
        <FlipPanel index={index} active={tab === "flip"} />
      </div>
      <div className={tab === "vwap" ? "flex flex-1 min-h-0 flex-col overflow-hidden" : "hidden"}>
        <StandardVwapPanel index={index} active={tab === "vwap"} />
      </div>

      <div className="sow-footer-scroll sow-glass-footer-bar w-full min-w-0 shrink-0 text-[11px]">
        <div className="flex min-w-max items-center gap-2">
          <span className="text-[10px] text-muted-foreground shrink-0"> </span>
          <div className="flex ml-auto flex-nowrap items-center gap-2 pr-1">
            <div className="sow-glass-exit-group">
              <button
                type="button"
                disabled={exitBusy}
                onClick={() => void exitOpenPositions(25)}
                className={`sow-glass-exit-btn${exitSelected === 25 ? " sow-glass-exit-btn--lit" : ""}`}
              >
                Exit 25%
              </button>
              <button
                type="button"
                disabled={exitBusy}
                onClick={() => void exitOpenPositions(50)}
                className={`sow-glass-exit-btn${exitSelected === 50 ? " sow-glass-exit-btn--lit" : ""}`}
              >
                Exit 50%
              </button>
              <button
                type="button"
                disabled={exitBusy}
                onClick={() => void exitOpenPositions(75)}
                className={`sow-glass-exit-btn${exitSelected === 75 ? " sow-glass-exit-btn--lit" : ""}`}
              >
                Exit 75%
              </button>
              <button
                type="button"
                disabled={exitBusy}
                onClick={() => void exitOpenPositions(100)}
                className={`sow-glass-exit-btn sow-glass-exit-btn--all${exitSelected === 100 ? " sow-glass-exit-btn--lit" : ""}`}
              >
                Exit All
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
