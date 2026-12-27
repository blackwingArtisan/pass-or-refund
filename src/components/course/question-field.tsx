import { Field, Textarea } from "@/components/ui";
import { MAX_ANSWER_CHARS } from "@/lib/course/policy";

/** One written question: the question itself is the label, so it reads above the box it belongs to. */
export function QuestionField({ id, number, text, points, value, disabled, onChange, testId }: { id: string; number: number; text: string; points: number; value: string; disabled: boolean; onChange: (value: string) => void; testId: string }) {
  return (
    <Field
      htmlFor={id}
      label={
        <span className="block text-base leading-snug text-zinc-900">
          {number}. {text} <span className="whitespace-nowrap text-sm font-normal text-zinc-500">({points} points)</span>
        </span>
      }
    >
      <Textarea id={id} data-testid={testId} rows={4} maxLength={MAX_ANSWER_CHARS} placeholder="A sentence or two in your own words" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}
