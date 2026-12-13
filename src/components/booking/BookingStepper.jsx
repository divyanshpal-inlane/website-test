// Road-style progress bar from the funnel design: a dashed lane, a green
// "done" fill and the toy-car marker under the current step's label.
// Props and step semantics are unchanged from the previous stepper.
export default function BookingStepper({ step, step2Label = 'Schedule' }) {
  const steps = [
    // The same three labels on every path (the journey no longer renames the middle step).
    { n: 1, label: 'About you' },
    { n: 2, label: 'Course & time' },
    { n: 3, label: 'Review & pay' },
  ];

  const index = Math.min(Math.max(step, 1), steps.length) - 1;
  // Centre of the active label's column, so the car sits under its label.
  const pct = ((index + 0.5) / steps.length) * 100;

  return (
    <div className='sticky top-0 z-30 -mx-4 -mt-8 mb-6 border-b border-lane-hairline bg-lane-cream/95 px-4 pb-2 pt-3 backdrop-blur sm:-mx-6 sm:-mt-12 sm:mb-8 sm:px-6' data-testid='booking-stepper'>
      <div className='mx-auto w-full max-w-[760px]'>
      <div className='relative px-[15px]'>
        <div className='relative h-3 rounded-[6px] bg-lane-track'>
          <div className='pointer-events-none absolute inset-0 overflow-hidden rounded-[6px]'>
            <div
              className='absolute inset-x-0 top-1/2 h-[1.5px] -translate-y-1/2'
              style={{
                backgroundImage:
                  'repeating-linear-gradient(90deg, #ffffff 0 11px, transparent 11px 22px)',
              }}
            />
          </div>
          <div
            className='absolute left-0 top-0 h-3 rounded-[6px] bg-lane-green transition-[width] duration-500 ease-out'
            style={{ width: `${pct}%` }}
          />
          <img
            src='/lane-funnel-car.svg'
            alt=''
            aria-hidden='true'
            className='absolute top-1/2 z-10 h-[18px] w-[30px] -translate-x-1/2 -translate-y-1/2 transition-[left] duration-500 ease-out'
            style={{ left: `${pct}%` }}
          />
        </div>

        <ol className='mt-2 flex list-none items-start gap-1 text-center text-[11px] leading-[1.35] sm:text-[13px]'>
          {steps.map((s, i) => {
            const done = i < index;
            const active = i === index;
            const tone = done
              ? 'font-semibold text-lane-ink'
              : active
                ? 'font-extrabold text-lane-ink'
                : 'font-normal text-lane-grey';
            return (
              <li key={s.n} className='min-w-0 flex-1 px-0.5'>
                <span className={tone}>{done ? `✓ ${s.label}` : s.label}</span>
              </li>
            );
          })}
        </ol>
      </div>
      </div>
    </div>
  );
}