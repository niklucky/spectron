import { createJiraFieldOnImport, createJiraJsonOnImport, type ProjectField } from "@spectron/shared";
import { MappingPicker, type MappingChoice } from "./mapping-picker";

/** The mapping picker with Jira's "create this field on import" choices. */
export function JiraFieldPicker({ name, value, options, createType, hintId, onChange }: {
  name: string;
  value: string;
  options: readonly MappingChoice[];
  createType?: ProjectField["type"] | undefined;
  hintId?: string | undefined;
  onChange: (id: string) => void;
}) {
  const creates: MappingChoice[] = [];
  if (createType) {
    creates.push({ id: createJiraFieldOnImport, name: "Create", badge: createType === "json" ? "JSON" : createType });
    if (createType !== "json" || value === createJiraJsonOnImport)
      creates.push({ id: createJiraJsonOnImport, name: "Create", badge: "JSON" });
  }
  return (
    <MappingPicker
      name={name}
      label={`Map fields ${name}`}
      value={value}
      options={options}
      actions={creates}
      searchPlaceholder="Search fields…"
      emptyText="No matching fields."
      unavailable={id => id === createJiraFieldOnImport || id === createJiraJsonOnImport ? "Create (unavailable)" : `${id} (unavailable)`}
      hintId={hintId}
      onChange={onChange}
    />
  );
}
