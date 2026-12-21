import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import App from "../../src/App";
import { useHabitatStore } from "../../src/store/habitatStore";
import { CreateColumnDialog } from "../../src/components/habitat/CreateColumnDialog";
import "../../src/index.css";

const bootProductionApp = new URLSearchParams(window.location.search).get("boot") === "app";

function BoardFixture() {
  const [open, setOpen] = useState(false);
  const [column, setColumn] = useState("");
  const theme = useHabitatStore((state) => state.theme);
  const toggleTheme = useHabitatStore((state) => state.toggleTheme);
  return (
    <section data-testid="runtime-fixture" data-theme={theme}>
      <button onClick={toggleTheme}>Toggle theme</button>
      <button onClick={() => setOpen(true)}>Add column</button>
      {/* Exercise light/dark utilities shipped by production Tailwind CSS. */}
      <output className="bg-amber-100 dark:bg-amber-900/20">{column}</output>
      <CreateColumnDialog habitatId="fixture" open={open} onClose={() => setOpen(false)}
        onAdd={(created) => setColumn(created.name)} />
    </section>
  );
}

function RuntimeFixture() {
  return (
    <>
      <BoardFixture />
      {bootProductionApp && <App />}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<RuntimeFixture />);
