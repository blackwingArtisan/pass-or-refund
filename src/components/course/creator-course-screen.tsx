"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CircleAlert, Fingerprint, Send } from "lucide-react";
import { showError } from "@/components/error-toast";
import { useKit } from "@/components/kit/kit-provider";
import { PageHeader } from "@/components/shell/app-shell";
import { useToast } from "@/components/toast";
import { Badge, Button, Card, CardBody, CardHeader, EmptyState, SkeletonCard } from "@/components/ui";
import { formatCents } from "@/lib/course/policy";
import { BuyBox } from "./course-screen";
import { Guarantee } from "./guarantee";
import { EarningsCard } from "./earnings-card";
import { QuestionField } from "./question-field";
import type { GradedAttempt } from "@/lib/course/types";
import type { Rubric } from "@/lib/grading/frozen/score-items";

interface CourseView {
  id: string;
  fingerprint: string;
  rubric: Rubric;
  notes: string;
  priceCents: number;
}

const grouped = (fingerprint: string) => fingerprint.match(/.{1,4}/g)?.join(" ") ?? fingerprint;

const VERDICT: Record<string, { label: string; tone: "success" | "warning" | "danger" }> = {
  met: { label: "Met", tone: "success" },
  partial: { label: "Partial", tone: "warning" },
  not_met: { label: "Missed", tone: "danger" },
};

const OUTCOME = { pass: "Passed", fail: "Not passed", review: "Goes to a person" } as const;

/** For a visitor who arrives from a shared link with no context: what to do here, and what happens. */
function HowItWorks({ questions }: { questions: number }) {
  const steps = [
    { title: questions === 1 ? "Answer the question" : `Answer ${questions} questions`, body: "No sign-up, and guessing is fine." },
    { title: "Get graded in seconds", body: "Claude, an AI model, quotes your words for each point you earn." },
    { title: "See your score", body: "Code adds up the points, and nothing you write is saved." },
  ];
  return (
    <section aria-label="How it works" className="mb-6">
      <ol data-testid="creator-how-it-works" className="grid gap-3 sm:grid-cols-3">
        {steps.map((step, i) => (
          <li key={step.title} className="flex gap-3 rounded-2xl border border-brand-200 bg-brand-50/60 px-4 py-3">
            <span aria-hidden className="flex size-6 shrink-0 items-center justify-center rounded-full bg-brand text-xs font-semibold text-brand-foreground">
              {i + 1}
            </span>
            <div>
              <p className="text-sm font-semibold text-zinc-900">{step.title}</p>
              <p className="mt-0.5 text-sm text-zinc-600">{step.body}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-3 text-xs text-zinc-500">A working demo on PayPal&rsquo;s test system, the sandbox. No real money moves.</p>
    </section>
  );
}

/** A creator's course at its shared link: the public rubric, its fingerprint, and a graded final check. */
export function CreatorCourseScreen({ id }: { id: string }) {
  const { kitFetch } = useKit();
  const { toast } = useToast();
  const [course, setCourse] = useState<CourseView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [result, setResult] = useState<(GradedAttempt & { fingerprint: string }) | null>(null);
  const [grading, setGrading] = useState(false);
  const resultCard = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    kitFetch<CourseView>(`/api/creator/courses/${encodeURIComponent(id)}`)
      .then((c) => live && setCourse(c))
      .catch((error: Error) => live && setProblem(error.message));
    return () => {
      live = false;
    };
  }, [id, kitFetch]);

  // The score appears above the form, out of sight of the button that was just pressed.
  useEffect(() => {
    if (result) resultCard.current?.scrollIntoView({ block: "start" });
  }, [result]);

  if (problem) return <EmptyState icon={<CircleAlert className="size-5" />} title="This course link doesn't work" description={problem} action={<Link href="/creator" className="text-sm font-medium text-brand underline">Set up a course</Link>} />;
  if (!course) return <SkeletonCard />;

  const { rubric } = course;
  const nothingWritten = rubric.questions.every((q) => !(answers[q.id] ?? "").trim());
  const run = result ? result.runs[result.shownRun] : null;

  async function submit() {
    setGrading(true);
    try {
      setResult(await kitFetch<GradedAttempt & { fingerprint: string }>(`/api/creator/courses/${encodeURIComponent(id)}/grade`, { method: "POST", json: { answers } }));
    } catch (error) {
      showError(toast, "Your answers weren't graded", error);
    } finally {
      setGrading(false);
    }
  }

  return (
    <>
      <PageHeader
        eyebrow="Pass or Refund: online courses that pay you back if they don't teach you"
        title={rubric.title}
        description={`This is the page for a short ${formatCents(course.priceCents)} course. It ends with a written test that an AI grades: score ${rubric.passMark} out of 100 to pass, or fail twice and get a refund.`}
      />
      <HowItWorks questions={rubric.questions.length} />
      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <div className="min-w-0 space-y-6">
          {result && run ? (
            <Card ref={resultCard} data-testid="creator-result" className="scroll-mt-20">
              <CardHeader
                title={`${result.score} / 100`}
                description={`Graded against the rubric with fingerprint ${grouped(result.fingerprint)}.`}
                action={<Badge tone={result.outcome === "pass" ? "success" : result.outcome === "review" ? "warning" : "danger"}>{OUTCOME[result.outcome]}</Badge>}
              />
              <CardBody className="space-y-4">
                {rubric.questions.map((q, qi) => (
                  <div key={q.id}>
                    <p className="text-sm font-semibold text-zinc-900">
                      {qi + 1}. {q.text}
                    </p>
                    <ul className="mt-1.5 space-y-1.5">
                      {q.items.map((item) => {
                        const scored = run.items.find((s) => s.id === item.id);
                        const verdict = VERDICT[scored?.verdict ?? "not_met"];
                        return (
                          <li key={item.id} data-testid={`creator-line-${item.id}`} className="rounded-lg border border-zinc-100 px-3 py-2 text-sm">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-zinc-800">{item.text}</span>
                              <span className="flex shrink-0 items-center gap-2 tabular-nums text-zinc-500">
                                {scored?.points ?? 0}/{item.points} <Badge tone={verdict.tone}>{verdict.label}</Badge>
                              </span>
                            </div>
                            {scored?.quote ? <p className="mt-1 border-l-2 border-zinc-200 pl-2 text-zinc-500 italic">&ldquo;{scored.quote}&rdquo;</p> : null}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </CardBody>
            </Card>
          ) : null}
          <Card id="final-check">
            <CardHeader title="Try the test for free" description="It's graded exactly like the real one. Buyers take it after the lessons, with the refund guarantee behind it." />
            <CardBody className="space-y-5">
              {rubric.questions.map((q, qi) => (
                <QuestionField key={q.id} id={`cc-${q.id}`} testId={`creator-answer-${q.id}`} number={qi + 1} text={q.text} points={q.points} value={answers[q.id] ?? ""} disabled={grading} onChange={(value) => setAnswers((a) => ({ ...a, [q.id]: value }))} />
              ))}
              <div className="flex flex-wrap items-center gap-3">
                <Button data-testid="creator-submit" icon={<Send className="size-4" />} loading={grading} disabled={nothingWritten} onClick={submit}>
                  {grading ? "Grading your answers" : "Grade my answers"}
                </Button>
                {nothingWritten ? <span className="text-sm text-zinc-500">Write an answer to get a score.</span> : null}
              </div>
            </CardBody>
          </Card>
        </div>
        <div className="min-w-0 space-y-6 self-start">
        <Card data-testid="creator-buy">
          <CardHeader title={formatCents(course.priceCents)} description="One payment, taken by PayPal when you buy." />
          <CardBody className="space-y-4">
            <BuyBox courseId={course.id} priceCents={course.priceCents}>
              <Guarantee priceCents={course.priceCents} />
              <p className="text-xs text-zinc-500">
                Your purchase locks this rubric, fingerprint <code className="font-mono text-zinc-900">{grouped(course.fingerprint)}</code>. You&rsquo;re graded on exactly these words.
              </p>
            </BuyBox>
          </CardBody>
        </Card>
        <EarningsCard course={course.id} />
        <Card>
          <CardHeader title="The rubric" description="Public, before anyone answers." />
          <CardBody className="space-y-4 text-sm">
            <div className="flex items-center gap-2 rounded-lg bg-zinc-50 px-3 py-2">
              <Fingerprint className="size-4 text-brand" />
              <span className="text-zinc-500">Fingerprint</span>
              <code data-testid="creator-course-fingerprint" className="font-mono font-semibold text-zinc-900">{grouped(course.fingerprint)}</code>
            </div>
            {rubric.questions.map((q, qi) => (
              <div key={q.id} data-testid="creator-rubric-question">
                <p className="font-medium text-zinc-900">
                  {qi + 1}. {q.text} <span className="font-normal text-zinc-500">({q.points} points)</span>
                </p>
                <ul className="mt-1 space-y-0.5 text-zinc-600">
                  {q.items.map((item) => (
                    <li key={item.id}>
                      {item.points} &middot; {item.text}
                    </li>
                  ))}
                  {q.caps.map((cap) => (
                    <li key={cap.id} className="text-amber-800">
                      At most {cap.max} if: {cap.text}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </CardBody>
        </Card>
        </div>
      </div>
    </>
  );
}
