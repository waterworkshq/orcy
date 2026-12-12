import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { create } from "zustand";
import { createThemeSlice } from "../../src/store/slices/themeSlice";
import { CreateColumnDialog } from "../../src/components/habitat/CreateColumnDialog";
import "../../src/index.css";

const useTheme = create(createThemeSlice);

function BoardFixture() {
  const [open, setOpen] = useState(false);
  const [column, setColumn] = useState("");
  const toggleTheme = useTheme((state) => state.toggleTheme);
  return (
    <>
      <button onClick={toggleTheme}>Toggle theme</button>
      <button onClick={() => setOpen(true)}>Add column</button>
      {/* Exercise a light/dark utility pair shipped by CreateTaskForm. */}
      <output className="bg-amber-100 dark:bg-amber-900/20">{column}</output>
      <CreateColumnDialog habitatId="fixture" open={open} onClose={() => setOpen(false)}
        onAdd={(created) => setColumn(created.name)} />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<BoardFixture />);
