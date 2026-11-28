import { ReactFlowProvider } from '@xyflow/react';
import { useMemo } from 'react';
import { CallButtons, CallPanel } from './call/CallControls';
import { useCopilot } from './copilot/copilot';
import { CopilotPanel } from './copilot/CopilotPanel';
import { Canvas } from './graph/Canvas';
import { useEditor } from './model/store';
import { erroredIds, validate } from './model/validate';
import { SidePanel } from './panel/SidePanel';
import { ReviewView } from './review/ReviewView';
import { TopBar } from './TopBar';
import { useUndoShortcuts } from './useUndoShortcuts';

export default function App() {
  const draft = useEditor((s) => s.draft);
  const issues = useMemo(() => validate(draft), [draft]);
  const errored = useMemo(() => erroredIds(issues), [issues]);
  const blocked = issues.some((i) => i.severity === 'error');
  const proposal = useCopilot((s) => s.proposal);
  useUndoShortcuts();

  return (
    <div className="app">
      <TopBar issues={issues} />
      <main className="workspace">
        {/* While the copilot's changes wait for review, the editor shows them before and after instead. */}
        {proposal ? (
          <ReviewView proposal={proposal} />
        ) : (
          <>
        <div className="canvas">
          <ReactFlowProvider>
            <Canvas errored={errored} />
          </ReactFlowProvider>
          {/* Top-left of the canvas, under the AgentEditor title: the call buttons, and the conversation below them. */}
          <div className="call-dock">
            <CallButtons blocked={blocked} />
            <CallPanel blocked={blocked} />
          </div>
        </div>
        <SidePanel issues={issues} />
          </>
        )}
      </main>
      {/* Along the bottom, the full width of the editor, like an IDE's assistant panel. */}
      <CopilotPanel />
    </div>
  );
}
