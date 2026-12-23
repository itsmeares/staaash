import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@staaash/ui/components/select";

// Monday first, with the numbers JavaScript gives them.
const DAYS = [
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
  { value: 0, label: "Sunday" },
];
const EVERY_DAY = "Every day";

/** "Every Monday", "Mon, Wed, Fri" or "Every day but Sunday". */
const daysLabel = (days: number[]) => {
  const on = DAYS.filter(({ value }) => days.includes(value));
  const off = DAYS.filter(({ value }) => !days.includes(value));
  if (!off.length) return EVERY_DAY;
  if (off.length === 1) return `${EVERY_DAY} but ${off[0]!.label}`;
  if (on.length === 1) return `Every ${on[0]!.label}`;
  return on.map(({ label }) => label.slice(0, 3)).join(", ");
};

/** Every day, or the days that are ticked. One always stays ticked. */
export function DaysSelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: number[];
  onChange: (days: number[]) => void;
}) {
  const isEveryDay = value.length === DAYS.length;
  const pick = (picked: string[]) => {
    const days =
      picked.includes(EVERY_DAY) && !isEveryDay
        ? DAYS.map((day) => day.value)
        : picked.filter((day) => day !== EVERY_DAY).map(Number);
    if (days.length) onChange(days.sort((a, b) => a - b));
  };
  return (
    <Select
      multiple
      value={isEveryDay ? [EVERY_DAY] : value.map(String)}
      onValueChange={pick}
    >
      <SelectTrigger className="w-full sm:w-50" id={id} size="sm">
        <SelectValue>{() => daysLabel(value)}</SelectValue>
      </SelectTrigger>
      <SelectContent align="end" alignItemWithTrigger={false}>
        <SelectItem value={EVERY_DAY}>{EVERY_DAY}</SelectItem>
        <SelectSeparator />
        {DAYS.map((day) => (
          <SelectItem key={day.value} value={String(day.value)}>
            {day.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
