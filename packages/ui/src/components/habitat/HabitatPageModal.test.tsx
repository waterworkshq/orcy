import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HabitatPage } from "./HabitatPage.js";

vi.mock("../../lib/useHabitatData.js", () => ({
  useHabitat: () => ({
    data: { habitat: { id: "board-1", name: "Test Board" }, columns: [], missions: [] },
    isLoading: false,
    error: null,
  }),
}));

vi.mock("../../api/index.js", () => ({
  api: {
    habitats: {
      get: vi.fn().mockResolvedValue({
        habitat: { id: "board-1", name: "Test Board" },
        columns: [],
        missions: [],
      }),
    },
    agents: { list: vi.fn().mockResolvedValue([]) },
    missions: { list: vi.fn().mockResolvedValue({ missions: [] }) },
  },
}));

vi.mock("./HabitatPulsePanel.js", () => ({ HabitatPulsePanel: () => null }));
vi.mock("./InsightsPanel.js", () => ({ InsightsPanel: () => null }));
vi.mock("./SkillPanel.js", () => ({ SkillPanel: () => null }));
vi.mock("./HealthScoreWidget.js", () => ({ HealthScoreWidget: () => null }));
vi.mock("./SprintSelector.js", () => ({ SprintSelector: () => null }));
vi.mock("./SprintPlanningPanel.js", () => ({ SprintPlanningPanel: () => null }));
vi.mock("../../hooks/useSSE.js", () => ({ useSSE: vi.fn() }));
vi.mock("../../hooks/useSSENotifications.js", () => ({ useSSENotifications: vi.fn() }));
vi.mock("../../hooks/usePresence.js", () => ({ usePresence: vi.fn() }));
vi.mock("../../hooks/useMediaQuery.js", () => ({ useIsMobile: vi.fn(() => false) }));
vi.mock("../../components/layout/DrawerBridgeContext.js", () => ({
  useRegisterDrawerBridge: () => () => () => undefined,
  DrawerBridgeProvider: ({ children }: any) => children,
}));

const mockNavigate = vi.fn();

vi.mock("./DependencyGraphModal.js", () => ({
  DependencyGraphModal: ({ onSelectMission }: { onSelectMission: (id: string) => void }) => (
    <button onClick={() => onSelectMission("mission-from-graph")}>Select graph mission</button>
  ),
}));

vi.mock("react-router-dom", () => ({
  useParams: vi.fn(() => ({ habitatId: "board-1" })),
  useSearchParams: vi.fn(() => [new URLSearchParams(), vi.fn()]),
  Link: ({ children, ...props }: any) => <a {...props}>{children}</a>,
  useNavigate: () => mockNavigate,
  useLocation: vi.fn(() => ({ pathname: "/board/board-1", search: "", hash: "", state: null })),
}));

const mockBoardStoreState: Record<string, any> = {
  isLoading: false,
  error: null,
  wipAlerts: {},
  presence: [],
  isBulkSelectMode: false,
  selectedMissionIds: [],
  setBulkSelectMode: vi.fn(),
  clearMissionSelection: vi.fn(),
  clearSelectionOnHabitatChange: vi.fn(),
};

const useHabitatStoreMock = vi.fn((selector?: any) => {
  if (selector) return selector(mockBoardStoreState);
  return mockBoardStoreState;
});

vi.mock("../../store/habitatStore.js", () => ({
  useHabitatStore: (...args: any[]) => useHabitatStoreMock(...args),
}));

const mockOpenModal = vi.fn();
const mockCloseModal = vi.fn();

let modalStoreState: Record<string, any> = {
  isOpen: false,
  selectedTaskId: null,
  openModal: mockOpenModal,
  closeModal: mockCloseModal,
};

const useModalStoreMock = vi.fn((selector?: any) =>
  selector ? selector(modalStoreState) : modalStoreState,
);

vi.mock("../../store/modalStore.js", () => ({
  useModalStore: (selector?: any) => useModalStoreMock(selector),
}));

vi.mock("./TaskDetailModal.js", () => ({
  TaskDetailModal: () => <div data-testid="task-detail-modal" />,
}));

vi.mock("./TaskDetailPanel.js", () => ({
  TaskDetailPanel: () => <div data-testid="task-detail-panel" />,
}));

vi.mock("./Habitat.js", () => ({
  Habitat: () => <div data-testid="habitat" />,
}));

vi.mock("./FilterBar.js", () => ({
  FilterBar: () => <div data-testid="filter-bar" />,
}));

vi.mock("./SideNavBar.js", () => ({
  SideNavBar: () => <div data-testid="side-nav-bar" />,
}));

vi.mock("../ui/Button.js", () => ({
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock("../ui/HelpDrawer.js", () => ({
  HelpDrawer: ({ children }: any) => <div>{children}</div>,
}));

vi.mock("../ui/HelpContent.js", () => ({
  HelpContent: () => <div />,
}));

vi.mock("./BulkActionBar.js", () => ({
  BulkActionBar: () => <div />,
}));

vi.mock("./MobileNav.js", () => ({
  MobileNav: () => <div />,
}));

function renderWithQC(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe("HabitatPage Modal Integration", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    modalStoreState = {
      isOpen: false,
      selectedTaskId: null,
      openModal: mockOpenModal,
      closeModal: mockCloseModal,
    };
    mockBoardStoreState.isBulkSelectMode = false;
  });

  afterEach(() => {
    cleanup();
  });

  it("does not render TaskDetailModal directly because AppShell owns the portable modal", () => {
    renderWithQC(<HabitatPage />);
    expect(screen.queryByTestId("task-detail-modal")).toBeNull();
  });

  it("does not render TaskDetailPanel", () => {
    renderWithQC(<HabitatPage />);
    expect(screen.queryByTestId("task-detail-panel")).toBeNull();
  });

  it("navigates to the selected Mission and closes the dependency graph", async () => {
    mockNavigate.mockClear();
    renderWithQC(<HabitatPage />);

    fireEvent.click(screen.getByRole("button", { name: /dependencies/i }));
    const mission = await screen.findByRole("button", { name: "Select graph mission" });
    fireEvent.click(mission);

    expect(mockNavigate).toHaveBeenCalledExactlyOnceWith("/missions/mission-from-graph");
    await waitFor(() => expect(mission.isConnected).toBe(false));
  });
});
