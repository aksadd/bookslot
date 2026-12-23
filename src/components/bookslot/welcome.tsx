import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  BellRing,
  CalendarDays,
  Check,
  Clock3,
  FlaskConical,
  Layers2,
  Menu,
  Pause,
  X,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UsersRound,
  Video,
} from "lucide-react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Collapse, Reveal } from "./motion";
import { Avatar, Brand, RescueMark, StatusBadge } from "./ui";
import { ThemeBoundary } from "@/components/theme-boundary";
import { useAccountSession } from "./account-session";

const pillars = [
  {
    icon: CalendarDays,
    title: "Intelligent scheduling",
    text: "Working hours, holidays, service durations, buffers and each specialist’s own calendar decide what is bookable — the same rules for customers and for your team.",
  },
  {
    icon: BellRing,
    title: "Reconfirmation",
    text: "Ask customers to confirm they are coming, with a clear deadline and grace period. A reminder only asks; the appointment is confirmed when the customer answers.",
  },
  {
    icon: RefreshCw,
    title: "Slot Rescue",
    text: "When an appointment is cancelled, the time is held and offered to people on your waitlist. An accepted offer becomes a new appointment, linked to the one it replaced.",
  },
];

const features = [
  [
    CalendarDays,
    "Day, week and month calendar",
    "One lane per specialist, with conflicts made visible.",
  ],
  [Layers2, "Services and capacity", "Durations, buffers, group capacity, in-person or virtual."],
  [UsersRound, "Customer history", "Upcoming visits, attendance and notes — facts, not scores."],
  [FlaskConical, "Policy Simulator", "See what your policies would do before they affect anyone."],
  [
    ShieldCheck,
    "Booking limits",
    "Verification, booking limits and manual review with stated reasons.",
  ],
  [
    Sparkles,
    "Booking Page Studio",
    "Your name, colours and service order on a page that feels like yours.",
  ],
  [Clock3, "Time Lens", "Busy periods, gaps and unused capacity, read from your calendar."],
] as const;

const useCases = [
  [
    "Salons, studios and clinics",
    "Fill last-minute cancellations instead of losing the chair time.",
  ],
  ["Consultants and coaches", "Protect focused sessions with notice periods and buffers."],
  ["Tutors and educators", "Recurring demand, limited hours and a waitlist that actually moves."],
  [
    "Freelancers and service providers",
    "A professional booking page without running a front desk.",
  ],
];

const faqs: [string, string][] = [
  [
    "What does the beta cost?",
    "Bookslot is free during the beta. You can publish a booking page without adding a card.",
  ],
  [
    "How do I get started?",
    "Create an account, verify your email, then sign in. Choose Set up your business, add a service and review the page before publishing.",
  ],
  [
    "Do customers need an account?",
    "No. Send them the link from your published workspace. They choose an available time and enter their contact details.",
  ],
  [
    "Will my customers receive email reminders?",
    "Account verification and recovery use email. For this beta, share appointment details and private management links directly with your customers. Only approved test addresses receive appointment emails during staging. Video calls are unavailable.",
  ],
  [
    "What happens in a preview?",
    "Your published page receives real bookings. The separate demo uses fictional data and has its own local profiles.",
  ],
];
const rescueSteps = [
  {
    label: "Cancelled",
    title: "Zahir cancels his 11:00 haircut",
    detail: "The appointment keeps its history. The time is held for the waitlist.",
  },
  {
    label: "Offered",
    title: "Mia is first on the waitlist",
    detail: "She receives a 15-minute offer for exactly this time.",
  },
  {
    label: "Accepted",
    title: "Mia accepts",
    detail: "A new appointment is created, linked to the cancelled one.",
  },
  {
    label: "Recovered",
    title: "The 11:00 slot is full again",
    detail: "Had nobody accepted, the time would simply have become bookable again.",
  },
];

/** The recovery of one unused slot, stepped through automatically (with a pause control). */
function RescueDemo() {
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    // Autoplay only for visitors who have not asked for reduced motion.
    setPlaying(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, []);
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setStep((s) => (s + 1) % rescueSteps.length), 3200);
    return () => clearInterval(timer);
  }, [playing]);
  const current = rescueSteps[step] ?? rescueSteps[0]!;

  return (
    <div className="rescue-demo" aria-label="Slot Rescue example">
      <div className="rescue-demo-head">
        <span className="eyebrow">
          <RescueMark waiting={step < 2} pulseKey={step >= 2 ? "done" : "open"} />
          SLOT RESCUE · PREVIEW
        </span>
        <button
          className="icon-button"
          aria-label={playing ? "Pause the example" : "Play the example"}
          onClick={() => setPlaying((v) => !v)}
        >
          {playing ? <Pause size={15} /> : <Play size={15} />}
        </button>
      </div>
      <div className="rhythm-hours" aria-hidden="true">
        {["9", "10", "11", "12", "1", "2", "3", "4", "5"].map((h) => (
          <span key={h}>{h}</span>
        ))}
      </div>
      <div className="rhythm-track" aria-hidden="true">
        <span className="rhythm-slot muted-slot" style={{ left: "0%", width: "10%" }} />
        <span className="rhythm-slot mint" style={{ left: "12.5%", width: "9.4%" }} />
        <span
          className={`rhythm-slot rescue-slot stage-${step}`}
          style={{ left: "25%", width: "9.4%" }}
        >
          <small>{step === 0 ? "" : step === 1 ? "?" : "MC"}</small>
        </span>
        <span className="rhythm-slot mint" style={{ left: "43.75%", width: "9.4%" }} />
        <span className="rhythm-slot peach" style={{ left: "56.25%", width: "6.25%" }} />
        <span className="rhythm-slot lavender" style={{ left: "75%", width: "18.75%" }} />
      </div>
      <div className="rescue-demo-body" aria-live="polite">
        <Avatar
          key={`a${step}`}
          name={step === 0 ? "ZM" : "MC"}
          color={step === 0 ? "peach" : "mint"}
        />
        <div key={`t${step}`}>
          <strong>{current.title}</strong>
          <p>{current.detail}</p>
        </div>
        <StatusBadge
          key={`s${step}`}
          status={step === 0 ? "Cancelled" : step === 1 ? "Awaiting reconfirmation" : "Confirmed"}
        />
      </div>
      <ol className="rescue-steps">
        {rescueSteps.map((s, i) => (
          <li key={s.label}>
            <button
              className={i === step ? "current" : i < step ? "done" : ""}
              aria-current={i === step ? "step" : undefined}
              onClick={() => {
                setStep(i);
                setPlaying(false);
              }}
            >
              <b>{i < step ? <Check size={12} aria-hidden="true" /> : i + 1}</b>
              {s.label}
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function Welcome() {
  return (
    <ThemeBoundary className="theme-light">
      <WelcomeContent />
    </ThemeBoundary>
  );
}

function WelcomeContent() {
  const [menu, setMenu] = useState(false);

  const account = useAccountSession();
  const workspaceLabel = account.session
    ? account.hasWorkspace
      ? "Open the workspace"
      : "Set up your business"
    : "Sign in";
  const workspaceHref = account.session ? account.workspaceHref : "/settings?section=account";
  const setupLabel = account.session ? "Set up another business" : "Sign up";
  return (
    <div className="welcome theme-light">
      <header className="welcome-nav">
        <Link to="/welcome" aria-label="Bookslot home">
          <Brand />
        </Link>
        <nav aria-label="Sections">
          <a href="#how">How it works</a>
          <a href="#features">Features</a>
          <a href="#pricing">Pricing</a>
          <a href="#faq">FAQ</a>
        </nav>
        <div className="welcome-nav-actions">
          <a className="button compact primary" href={workspaceHref}>
            {workspaceLabel} <ArrowRight size={14} />
          </a>
          <button
            className="icon-button welcome-menu-button"
            aria-label={menu ? "Close menu" : "Open menu"}
            aria-expanded={menu}
            onClick={() => setMenu((v) => !v)}
          >
            {menu ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </header>
      <Collapse open={menu} className="welcome-mobile-nav">
        <nav aria-label="Sections (mobile)" onClick={() => setMenu(false)}>
          <a href="#how">How it works</a>
          <a href="#features">Features</a>
          <a href="#pricing">Pricing</a>
          <a href="#faq">FAQ</a>
          <Link to="/onboarding">{setupLabel}</Link>
        </nav>
      </Collapse>

      <main>
        <section className="welcome-hero">
          <div className="welcome-hero-copy">
            <span className="eyebrow">BOOKSLOT · ONLINE SCHEDULING</span>
            <h1>Turn open hours into appointments.</h1>
            <p>
              Share one booking link. Customers choose a time that works, and you see the
              appointment in your calendar.
            </p>
            <div className="welcome-cta">
              <Link className="button primary" to="/onboarding">
                {account.hasWorkspace ? "Add a business" : "Create your booking page"}{" "}
                <ArrowRight size={16} />
              </Link>
              <a
                className="button"
                href="https://bookslot-portfolio.vercel.app/"
                target="_blank"
                rel="noopener noreferrer"
              >
                Explore the demo ↗
              </a>
            </div>
            <small className="muted">Free during beta · No credit card required</small>
          </div>
          <RescueDemo />
        </section>

        <Reveal as="section" className="welcome-section" id="how">
          <span className="eyebrow">HOW IT WORKS</span>
          <h2>Three things, done properly</h2>
          <div className="welcome-pillars">
            {pillars.map(({ icon: Icon, title, text }) => (
              <article key={title}>
                <span className="service-icon">
                  <Icon size={20} aria-hidden="true" />
                </span>
                <h3>{title}</h3>
                <p>{text}</p>
              </article>
            ))}
          </div>
        </Reveal>

        <Reveal as="section" className="welcome-section welcome-band">
          <div>
            <span className="eyebrow">ONE SHARED CALENDAR</span>
            <h2>The customer and the business see the same truth</h2>
            <p>
              Bookings made on your published page appear in your calendar. When plans change, share
              a private management link with your customer.
            </p>
          </div>
          <ul className="welcome-lifecycle" aria-label="Appointment lifecycle">
            {(
              [
                "Pending verification",
                "Confirmed",
                "Awaiting reconfirmation",
                "In progress",
                "Completed",
                "Cancelled",
                "No-show",
              ] as const
            ).map((status) => (
              <li key={status}>
                <StatusBadge status={status} />
              </li>
            ))}
          </ul>
        </Reveal>

        <Reveal as="section" className="welcome-section" id="features">
          <span className="eyebrow">WHAT IS INCLUDED</span>
          <h2>A complete scheduling workspace</h2>
          <div className="welcome-features">
            {features.map(([Icon, title, text]) => (
              <article key={title}>
                <Icon size={19} aria-hidden="true" />
                <h3>{title}</h3>
                <p>{text}</p>
              </article>
            ))}
          </div>
        </Reveal>

        <Reveal as="section" className="welcome-section">
          <span className="eyebrow">WHO IT IS FOR</span>
          <h2>Built for time-based work</h2>
          <div className="welcome-uses">
            {useCases.map(([title, text]) => (
              <article key={title}>
                <h3>{title}</h3>
                <p>{text}</p>
              </article>
            ))}
          </div>
        </Reveal>

        <Reveal as="section" className="welcome-section" id="pricing">
          <span className="eyebrow">PRICING</span>
          <h2>Free during beta</h2>
          <p>
            Publish your booking page, manage appointments and keep your team’s calendar in sync. No
            subscription or credit card required.
          </p>
          <div className="welcome-cta">
            <Link className="button primary" to="/onboarding">
              Create your booking page <ArrowRight size={16} />
            </Link>
          </div>
        </Reveal>

        <Reveal as="section" className="welcome-section welcome-faq" id="faq">
          <span className="eyebrow">QUESTIONS</span>
          <h2>Frequently asked</h2>
          <Accordion type="single" collapsible>
            {faqs.map(([question, answer]) => (
              <AccordionItem key={question} value={question}>
                <AccordionTrigger>{question}</AccordionTrigger>
                <AccordionContent>{answer}</AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </Reveal>

        <section className="welcome-final">
          <h2>See it with your own business</h2>
          <p>Add your hours, your first service and a specialist. Publish when you’re ready.</p>
          <div className="welcome-cta">
            <Link className="button primary" to="/onboarding">
              Set up your business <ArrowRight size={16} />
            </Link>
          </div>
        </section>
      </main>

      <footer className="welcome-footer">
        <div>
          <Brand />
          <p>Turn open hours into appointments. · bookslot.me</p>
        </div>
        <nav aria-label="Footer">
          <a href={workspaceHref}>{workspaceLabel}</a>
          <Link to="/onboarding">Set up your business</Link>
          <a href="#faq">Help</a>
        </nav>
        <small>Free beta · Bookings on published pages are stored by Bookslot.</small>
      </footer>
    </div>
  );
}
