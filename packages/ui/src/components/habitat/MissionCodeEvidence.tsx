import { CodeEvidencePanel } from "./CodeEvidencePanel.js";

interface MissionCodeEvidenceProps {
  missionId: string;
}

export function MissionCodeEvidence({ missionId }: MissionCodeEvidenceProps) {
  return <CodeEvidencePanel key={missionId} targetType="mission" targetId={missionId} />;
}
