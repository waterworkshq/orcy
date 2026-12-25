import React, { useState, useEffect, useImperativeHandle, forwardRef, useCallback, useRef } from "react";
import { Button } from "../../ui/Button.js";
import { useHabitatSettingsSaver } from "../../../hooks/useHabitatSettingsSaver.js";

interface GeneralTabProps {
  habitatId: string;
  boardName: string;
  boardDescription: string;
  onUpdate: (habitat: import("../../../types/index.js").PublicHabitat) => void;
  onClose: () => void;
  onSavingChange?: (saving: boolean) => void;
  onFailedSaveChange?: (hasFailedSave: boolean) => void;
  onExportOpen: () => void;
  onImportOpen: () => void;
  onDeleteOpen: () => void;
  /** Opens the Mission Template Manager for this Habitat. Without it the Templates action is not shown. */
  onTemplatesOpen?: () => void;
}

export interface GeneralTabHandle {
  save: () => Promise<void>;
}

export const GeneralTab = forwardRef<GeneralTabHandle, GeneralTabProps>(function GeneralTab(
  {
    habitatId,
    boardName,
    boardDescription,
    onUpdate,
    onClose,
    onSavingChange,
    onFailedSaveChange,
    onExportOpen,
    onImportOpen,
    onDeleteOpen,
    onTemplatesOpen,
  },
  ref,
) {
  const [name, setName] = useState(boardName);
  const [description, setDescription] = useState(boardDescription);
  const { saving, error, saveSettings } = useHabitatSettingsSaver({ habitatId: habitatId, onUpdate });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);

  useEffect(() => {
    if (error !== null) {
      onFailedSaveChange?.(true);
    }
  }, [error, onFailedSaveChange]);

  const handleSave = useCallback(async () => {
    const saved = await saveSettings(
      {
        name: name.trim() || boardName,
        description: description.trim(),
      },
      "Habitat settings saved",
    );
    if (!mountedRef.current) return;
    if (saved) {
      onClose();
    } else {
      onFailedSaveChange?.(true);
    }
  }, [saveSettings, name, boardName, description, onClose, onFailedSaveChange]);

  useImperativeHandle(ref, () => ({ save: handleSave }), [handleSave]);

  return (
    <>
      <div className="space-y-4">
        {error && (
          <div
            role="alert"
            className="rounded border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
          >
            {error}
          </div>
        )}
        <div>
          <label className="mb-1 block text-sm font-medium">Habitat Name</label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium">Description</label>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            rows={3}
            className="w-full rounded border border-input bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary"
          />
        </div>
      </div>
      <div className="mt-6 pt-4 border-t px-6 pb-4">
        <h4 className="text-sm font-medium mb-2">Import / Export</h4>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={onExportOpen}>
            Export
          </Button>
          <Button variant="outline" size="sm" onClick={onImportOpen}>
            Import
          </Button>
        </div>
      </div>
      {onTemplatesOpen && (
        <div className="mt-2 pt-4 border-t px-6 pb-4">
          <h4 className="text-sm font-medium mb-2">Mission Templates</h4>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={onTemplatesOpen}>
              Templates
            </Button>
          </div>
        </div>
      )}
      <div className="mt-2 pt-4 border-t px-6 pb-4">
        <h4 className="text-sm font-medium text-destructive mb-2">Danger Zone</h4>
        <Button variant="destructive" size="sm" onClick={onDeleteOpen}>
          Delete Habitat
        </Button>
      </div>
    </>
  );
});
