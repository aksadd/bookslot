import { useEffect, useState } from 'react'
import type { Language } from './translations'
import { copy } from './translations'
import './App.css'

type Theme = 'light' | 'dark'
type Copy = (typeof copy)[Language]

const COPYRIGHT_YEAR = new Date().getFullYear()

const iconPaths: Record<string, string> = {
  calendar: 'M8 2v4m8-4v4M3 10h18M5 4h14a2 2 0 0 1 2 2v13H3V6a2 2 0 0 1 2-2Zm2 10h3m4 0h3m-10 4h3',
  video: 'm15 10 5-3v10l-5-3M4 6h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z',
  sparkle: 'm12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-2-5.8L4 11l6-2.2L12 3Zm7 12 .9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15Z',
  team: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m17-10a4 4 0 0 1 0 8m-10-12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm9-3a4 4 0 0 1-1 7',
  pay: 'M3 7h18v13H3zM3 7l2-4h14l2 4m-18 5h18m-14 4h4',
  crm: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m7-10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm7-5h6m-3-3v6',
  discover: 'M20 11a8 8 0 1 1-8-8m8 0v6h-6m1-1-6 6',
  automate: 'M12 2v3m0 14v3M4.93 4.93l2.12 2.12m9.9 9.9 2.12 2.12M2 12h3m14 0h3M4.93 19.07l2.12-2.12m9.9-9.9 2.12-2.12M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
  arrow: 'M5 12h14m-7-7 7 7-7 7',
  moon: 'M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.6 8.6 0 1 0 11 11Z',
  sun: 'M12 3v2m0 14v2M5.64 5.64l1.42 1.42m9.88 9.88 1.42 1.42M3 12h2m14 0h2M5.64 18.36l1.42-1.42m9.88-9.88 1.42-1.42M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
  mic: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Zm-7 10a7 7 0 0 0 14 0m-7 7v3m-4 0h8',
  camera: 'M14 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2l6 3V6l-6 3V7a2 2 0 0 0-2-2Z',
  share: 'M12 16V3m-5 5 5-5 5 5M4 14v6h16v-6',
  close: 'm6 6 12 12M18 6 6 18',
}

function Icon({ name, className = '' }: { name: string; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.6"
      viewBox="0 0 24 24"
    >
      <path d={iconPaths[name]} />
    </svg>
  )
}

function BrandMark({ compact = false }: { compact?: boolean }) {
  return (
    <a aria-label="BookSlot home" className={`brand${compact ? ' brand--compact' : ''}`} href="#top">
      <svg aria-hidden="true" className="brand__symbol" viewBox="0 0 36 36">
        <path d="M7 8.5h15.5a6.5 6.5 0 0 1 0 13H13v6H7V8.5Z" fill="currentColor" />
        <path d="M17 15h12v12H17z" fill="var(--page)" />
        <path d="M20 18h6v6h-6z" fill="currentColor" />
      </svg>
      <span>bookslot</span>
    </a>
  )
}

function readPreference(key: string, allowed: string[], fallback: string) {
  try {
    const saved = window.localStorage.getItem(key)
    return saved && allowed.includes(saved) ? saved : fallback
  } catch {
    return fallback
  }
}

function BookingPreview({ t, language }: { t: Copy; language: Language }) {
  const [day, setDay] = useState(0)
  const [time, setTime] = useState<string | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [zone, setZone] = useState('America/New_York')
  const locale = language === 'ar' ? 'ar' : language === 'fr' ? 'fr-FR' : 'en-US'
  const dates = [17, 18, 19, 20].map((date) => new Date(2026, 2, date))
  const dateLabels = dates.map((date) =>
    new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date),
  )
  const zoneLabel = zone === 'America/New_York' ? t.newYork : t.paris

  return (
    <div className="booking-window">
      <div className="window-bar">
        <div className="window-dots" aria-hidden="true"><i /><i /><i /></div>
        <span className="window-address">bookslot.me / mara</span>
        <span className="window-tag">{t.previewOnly}</span>
      </div>
      <div className="booking-body">
        <div className="booking-profile">
          <div className="avatar avatar--mara" aria-hidden="true">MC</div>
          <div>
            <p className="eyebrow">{t.bookingCardLabel}</p>
            <h3>Mara Chen</h3>
            <p className="profile-role">{t.role}</p>
          </div>
          <span className="booking-length">{t.duration}</span>
        </div>
        <p className="booking-intro">{t.meetingWith} Mara.</p>
        <div className="booking-controls">
          <div className="calendar-pane">
            <div className="calendar-heading">
              <span>{t.chooseDate}</span>
              <strong>{t.dateMonth} 2026</strong>
            </div>
            <div className="date-list" role="group" aria-label={t.chooseDate}>
              {dates.map((date, index) => (
                <button
                  aria-pressed={day === index}
                  className={`date-option${day === index ? ' is-selected' : ''}`}
                  key={date.toISOString()}
                  onClick={() => { setDay(index); setTime(null); setConfirmed(false) }}
                  type="button"
                >
                  <span>{dateLabels[index]}</span>
                  <strong>{new Intl.DateTimeFormat(locale, { day: 'numeric' }).format(date)}</strong>
                </button>
              ))}
            </div>
            <label className="timezone-select">
              <span>{t.timezone}</span>
              <select aria-label={t.timezone} onChange={(event) => setZone(event.target.value)} value={zone}>
                <option value="America/New_York">{t.newYork} · UTC−04:00</option>
                <option value="Europe/Paris">{t.paris} · UTC+01:00</option>
              </select>
            </label>
          </div>
          <div className="times-pane">
            <div className="calendar-heading">
              <span>{t.chooseTime}</span>
              <strong>{dateLabels[day]} {new Intl.DateTimeFormat(locale, { day: 'numeric' }).format(dates[day])} {t.dateMonth}</strong>
            </div>
            <div className="time-list" role="group" aria-label={t.chooseTime}>
              {['09:30', '11:00', '13:30'].map((slot) => (
                <button
                  aria-pressed={time === slot}
                  className={`time-option${time === slot ? ' is-selected' : ''}`}
                  key={slot}
                  onClick={() => { setTime(slot); setConfirmed(false) }}
                  type="button"
                >
                  {slot}
                </button>
              ))}
            </div>
            <button
              className="button button--primary booking-submit"
              disabled={!time}
              onClick={() => setConfirmed(true)}
              type="button"
            >
              {t.confirmBooking}<Icon name="arrow" />
            </button>
            <p aria-live="polite" className={`booking-feedback${confirmed ? ' is-confirmed' : ''}`}>
              {confirmed ? t.bookingConfirmedBody : time ? `${time} · ${zoneLabel}` : t.selectTimeFirst}
            </p>
            {confirmed && (
              <button className="text-button" onClick={() => { setConfirmed(false); setTime(null) }} type="button">
                {t.bookAnother}
              </button>
            )}
          </div>
        </div>
        <div className="booking-footer">
          <span className="secure-dot" aria-hidden="true" />
          {confirmed ? t.bookingConfirmed : t.previewOnly}
        </div>
      </div>
    </div>
  )
}

function MeetingPreview({ t }: { t: Copy }) {
  const [active, setActive] = useState(false)
  const [muted, setMuted] = useState(false)
  const [cameraOff, setCameraOff] = useState(false)
  const [sharing, setSharing] = useState(false)

  const endPreview = () => {
    setActive(false)
    setMuted(false)
    setCameraOff(false)
    setSharing(false)
  }

  return (
    <div className={`meeting-window${active ? ' meeting-window--active' : ''}`}>
      <header className="meeting-header">
        <div className="meeting-brand"><span className="meeting-live-dot" />{t.meetingRoom}</div>
        <span>{t.meetingSubtitle}</span>
        <span className="meeting-duration">{t.meetingDuration}</span>
      </header>
      <div className={`meeting-stage${sharing ? ' is-sharing' : ''}`}>
        <div className={`person-tile person-tile--one${cameraOff ? ' camera-muted' : ''}`}>
          <div className="person-art person-art--one"><span /></div>
          <span className="person-name">Mara Chen <small>· {muted ? t.mutedRole : t.hostRole}</small></span>
          {cameraOff && <span className="camera-placeholder">MC</span>}
        </div>
        <div className="person-tile person-tile--two">
          <div className="person-art person-art--two"><span /></div>
          <span className="person-name">Alex Rivera <small>· {t.guestRole}</small></span>
        </div>
        {sharing && <div className="share-preview"><Icon name="share" /><span>{t.sampleShare}</span></div>}
        {!active && (
          <button className="meeting-start" onClick={() => setActive(true)} type="button">
            <span className="play-mark">▶</span>{t.previewMeeting}
          </button>
        )}
        {active && <span className="meeting-active-label">{t.previewPeople}</span>}
      </div>
      <div className="meeting-controls">
        <button aria-label={muted ? t.micOff : t.micOn} aria-pressed={muted} className={muted ? 'control-is-off' : ''} onClick={() => setMuted(!muted)} type="button">
          <Icon name="mic" /><span>{t.mic}</span>
        </button>
        <button aria-label={cameraOff ? t.cameraOff : t.cameraOn} aria-pressed={cameraOff} className={cameraOff ? 'control-is-off' : ''} onClick={() => setCameraOff(!cameraOff)} type="button">
          <Icon name="camera" /><span>{t.camera}</span>
        </button>
        <button aria-label={sharing ? t.shareOff : t.shareOn} aria-pressed={sharing} className={sharing ? 'control-is-on' : ''} onClick={() => setSharing(!sharing)} type="button">
          <Icon name="share" /><span>{t.shareScreen}</span>
        </button>
        {active && <button aria-label={t.endCall} className="control-end" onClick={endPreview} type="button"><Icon name="close" /><span>{t.leaveMeeting}</span></button>}
      </div>
      <p className="meeting-disclaimer">{t.previewOnly}</p>
    </div>
  )
}

const products = [
  { icon: 'calendar', name: 'Schedule', detail: 'scheduleProduct', number: '01' },
  { icon: 'video', name: 'Meet', detail: 'meetProduct', number: '02' },
  { icon: 'sparkle', name: 'AI', detail: 'aiProduct', number: '03' },
  { icon: 'team', name: 'Teams', detail: 'teamsProduct', number: '04' },
  { icon: 'pay', name: 'Pay', detail: 'payProduct', number: '05' },
  { icon: 'crm', name: 'CRM', detail: 'crmProduct', number: '06' },
  { icon: 'discover', name: 'Discover', detail: 'discoverProduct', number: '07' },
  { icon: 'automate', name: 'Automate', detail: 'automateProduct', number: '08' },
] as const

function App() {
  const [theme, setTheme] = useState<Theme>(() => readPreference('bookslot-theme', ['light', 'dark'], 'light') as Theme)
  const [language, setLanguage] = useState<Language>(() => readPreference('bookslot-language', ['en', 'fr', 'ar'], 'en') as Language)
  const [menuOpen, setMenuOpen] = useState(false)
  const t = copy[language]
  const rtl = language === 'ar'

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { window.localStorage.setItem('bookslot-theme', theme) } catch { /* Preferences remain usable when storage is disabled. */ }
  }, [theme])

  useEffect(() => {
    document.documentElement.lang = language
    document.documentElement.dir = rtl ? 'rtl' : 'ltr'
    document.title = copy[language].pageTitle
    try { window.localStorage.setItem('bookslot-language', language) } catch { /* Preferences remain usable when storage is disabled. */ }
  }, [language, rtl])

  const closeMenu = () => setMenuOpen(false)

  return (
    <div className="site-shell" id="top">
      <a className="skip-link" href="#main-content">{t.skipToContent}</a>
      <div className="announcement">
        <span className="announcement-mark" aria-hidden="true">✳</span>
        <span>{t.announcement}</span>
        <span className="announcement-separator">·</span>
        <span className="announcement-note">{t.previewStatus}</span>
      </div>
      <header className="site-header">
        <div className="header-inner">
          <BrandMark />
          <button
            aria-expanded={menuOpen}
            aria-label={menuOpen ? t.closeMenu : t.openMenu}
            className="menu-toggle"
            onClick={() => setMenuOpen(!menuOpen)}
            type="button"
          >
            <span /><span />
          </button>
          <nav aria-label={t.navigationLabel} className={`main-nav${menuOpen ? ' main-nav--open' : ''}`}>
            <a href="#schedule" onClick={closeMenu}>{t.schedule}</a>
            <a href="#products" onClick={closeMenu}>{t.products}</a>
            <a href="#workflow" onClick={closeMenu}>{t.howItWorks}</a>
            <a href="#faq" onClick={closeMenu}>{t.faq}</a>
          </nav>
          <div className="header-actions">
            <label className="language-control">
              <span className="sr-only">{t.language}</span>
              <select aria-label={t.language} onChange={(event) => setLanguage(event.target.value as Language)} value={language}>
                <option value="en">EN</option>
                <option value="fr">FR</option>
                <option value="ar">ع</option>
              </select>
            </label>
            <button
              aria-label={theme === 'light' ? t.darkTheme : t.lightTheme}
              className="theme-toggle"
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
              type="button"
            >
              <Icon name={theme === 'light' ? 'moon' : 'sun'} />
            </button>
            <a className="button button--header" href="#schedule">{t.bookTime}<Icon name="arrow" /></a>
          </div>
        </div>
      </header>

      <main id="main-content">
        <section className="hero section-wrap" aria-labelledby="hero-title">
          <div className="hero-copy">
            <p className="eyebrow hero-eyebrow"><span className="eyebrow-rule" />{t.previewBadge}</p>
            <h1 id="hero-title">{t.heroTitle}<br /><span>{t.heroTitleSecond}</span><br />{t.heroTitleThird}</h1>
            <p className="hero-description">{t.heroBody}</p>
            <div className="hero-actions">
              <a className="button button--primary" href="#schedule">{t.bookTime}<Icon name="arrow" /></a>
              <a className="button button--quiet" href="#workflow">{t.seeHow}<span className="button-play" aria-hidden="true">▶</span></a>
            </div>
            <div className="hero-footnote"><span className="tiny-check">✓</span>{t.previewOnly}</div>
          </div>
          <div className="hero-product" id="schedule">
            <div className="hero-index"><span>{t.bookingIndex}</span><span>{t.interactivePreview}</span></div>
            <BookingPreview language={language} t={t} />
            <div className="product-note"><span className="note-line" />{t.bookingSlogan}</div>
          </div>
          <div className="hero-side-note" aria-hidden="true"><span>{t.heroTitle}</span><i /><span>{t.heroTitleSecond}</span><i /><span>{t.heroTitleThird}</span></div>
        </section>

        <section className="meeting-section">
          <div className="meeting-layout section-wrap">
            <div className="meeting-copy">
              <p className="eyebrow"><span className="eyebrow-rule" />{t.meetingIndex}</p>
              <h2>{t.meetingHeadLead}<br /><em>{t.meetingHeadEm}</em><br />{t.meetingHeadClose}</h2>
              <p>{t.meetingDescription}</p>
              <div className="meeting-meta"><span className="meeting-meta-dot" />{t.previewPeople}<span className="meta-divider" />{t.noRealCall}</div>
            </div>
            <MeetingPreview t={t} />
          </div>
        </section>

        <section className="ecosystem-section section-wrap" id="products">
          <div className="section-heading">
            <div>
              <p className="eyebrow"><span className="eyebrow-rule" />{t.ecosystemEyebrow}</p>
              <h2>{t.ecosystemTitle}</h2>
            </div>
            <p>{t.ecosystemBody}</p>
          </div>
          <div className="product-grid">
            {products.map((product) => (
              <article className="product-card" key={product.name}>
                <div className="product-card-top"><span className="product-glyph"><Icon name={product.icon} /></span><span className="product-number">{product.number}</span></div>
                <div className="product-name-line"><h3>BookSlot <span>{product.name}</span></h3><span className="status-pill">{t.planned}</span></div>
                <p>{t[product.detail]}</p>
              </article>
            ))}
          </div>
          <p className="section-footnote"><span className="footnote-star">✳</span> {t.moduleDisclaimer}</p>
        </section>

        <section className="workflow-section" id="workflow">
          <div className="section-wrap">
            <div className="section-heading workflow-heading">
              <div>
                <p className="eyebrow"><span className="eyebrow-rule" />{t.workflowEyebrow}</p>
                <h2>{t.workflowTitle}</h2>
              </div>
              <p>{t.workflowBody}</p>
            </div>
            <div className="workflow-track">
              {[
                { number: '01', icon: 'calendar', title: t.stepOneTitle, body: t.stepOneBody },
                { number: '02', icon: 'arrow', title: t.stepTwoTitle, body: t.stepTwoBody },
                { number: '03', icon: 'video', title: t.stepThreeTitle, body: t.stepThreeBody },
                { number: '04', icon: 'sparkle', title: t.stepFourTitle, body: t.stepFourBody },
              ].map((step) => (
                <article className="workflow-step" key={step.number}>
                  <div className="workflow-step-top"><span>{step.number}</span><Icon name={step.icon} /></div>
                  <div className="workflow-node"><i /></div>
                  <h3>{step.title}</h3>
                  <p>{step.body}</p>
                </article>
              ))}
            </div>
            <p className="workflow-note"><span className="workflow-note-icon">↗</span> {t.workflowDisclaimer}</p>
          </div>
        </section>

        <section className="audience-section section-wrap">
          <div className="audience-intro">
            <p className="eyebrow"><span className="eyebrow-rule" />{t.useCasesEyebrow}</p>
            <h2>{t.useCasesTitle}</h2>
          </div>
          <div className="audience-grid">
            <article className="audience-card audience-card--individual">
              <div className="audience-icon audience-icon--individual"><span /><i /></div>
              <span className="audience-index">01 / {t.personal}</span>
              <h3>{t.individuals}</h3><p>{t.individualsBody}</p>
            </article>
            <article className="audience-card audience-card--professional">
              <div className="audience-icon audience-icon--professional"><span /><i /></div>
              <span className="audience-index">02 / {t.independent}</span>
              <h3>{t.professionals}</h3><p>{t.professionalsBody}</p>
            </article>
            <article className="audience-card audience-card--teams">
              <div className="audience-icon audience-icon--teams"><span /><i /><b /></div>
              <span className="audience-index">03 / {t.collaborative}</span>
              <h3>{t.teamsUse}</h3><p>{t.teamsBody}</p>
            </article>
            <article className="audience-card audience-card--business">
              <div className="audience-icon audience-icon--business"><span /><i /></div>
              <span className="audience-index">04 / {t.businessCategory}</span>
              <h3>{t.businesses}</h3><p>{t.businessesBody}</p>
            </article>
          </div>
        </section>

        <section className="integration-section">
          <div className="integration-layout section-wrap">
            <div className="integration-copy">
              <p className="eyebrow"><span className="eyebrow-rule" />{t.integrationsEyebrow}</p>
              <h2>{t.integrationsTitle}</h2>
              <p>{t.integrationsBody}</p>
              <span className="integration-disclaimer">{t.integrationNote}</span>
            </div>
            <div className="integration-map">
              <div className="integration-center">
                <BrandMark compact />
                <span>{t.integrationTagline.split('\n').map((line) => <span className="integration-tagline-line" key={line}>{line}</span>)}</span>
              </div>
              <div className="integration-orbit integration-orbit--one" />
              <div className="integration-orbit integration-orbit--two" />
              <div className="integration-node integration-node--calendar"><Icon name="calendar" /><span>{t.calendar}</span><small>{t.calendarProviders}</small></div>
              <div className="integration-node integration-node--video"><Icon name="video" /><span>{t.video}</span><small>{t.videoProviders}</small></div>
              <div className="integration-node integration-node--pay"><Icon name="pay" /><span>{t.payments}</span><small>{t.paymentProviders}</small></div>
              <div className="integration-label">{t.plannedConnections}</div>
            </div>
          </div>
        </section>

        <section className="roadmap-section section-wrap">
          <div className="section-heading roadmap-heading">
            <div>
              <p className="eyebrow"><span className="eyebrow-rule" />{t.roadmapEyebrow}</p>
              <h2>{t.roadmapTitle}</h2>
            </div>
            <p>{t.roadmapBody}</p>
          </div>
          <div className="roadmap-list">
            <article className="roadmap-item">
              <span className="roadmap-marker roadmap-marker--active">01</span>
              <span className="roadmap-status">{t.roadmapExploring}</span>
              <div><h3>{t.roadmapNow}</h3><p>{t.roadmapNowBody}</p></div>
              <span className="roadmap-arrow">↗</span>
            </article>
            <article className="roadmap-item">
              <span className="roadmap-marker">02</span>
              <span className="roadmap-status">{t.roadmapHorizon}</span>
              <div><h3>{t.roadmapNext}</h3><p>{t.roadmapNextBody}</p></div>
              <span className="roadmap-arrow">↗</span>
            </article>
            <article className="roadmap-item">
              <span className="roadmap-marker">03</span>
              <span className="roadmap-status">{t.roadmapIdeas}</span>
              <div><h3>{t.roadmapLater}</h3><p>{t.roadmapLaterBody}</p></div>
              <span className="roadmap-arrow">↗</span>
            </article>
          </div>
          <p className="roadmap-footnote">{t.roadmapDisclaimer}</p>
        </section>

        <section className="faq-section" id="faq">
          <div className="faq-layout section-wrap">
            <div className="faq-intro">
              <p className="eyebrow"><span className="eyebrow-rule" />{t.faqEyebrow}</p>
              <h2>{t.faqTitle}</h2>
            </div>
            <div className="faq-list">
              {[
                [t.faqOne, t.faqOneAnswer],
                [t.faqTwo, t.faqTwoAnswer],
                [t.faqThree, t.faqThreeAnswer],
                [t.faqFour, t.faqFourAnswer],
              ].map(([question, answer]) => (
                <details className="faq-item" key={question}>
                  <summary>{question}<span className="faq-plus" aria-hidden="true" /></summary>
                  <p>{answer}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="closing-section section-wrap">
          <div className="closing-mark" aria-hidden="true">B.</div>
          <div><p className="eyebrow"><span className="eyebrow-rule" />{t.closingEyebrow}</p><h2>{t.ctaTitle}</h2><p>{t.ctaBody}</p></div>
          <a className="button button--primary" href="#schedule">{t.ctaButton}<Icon name="arrow" /></a>
        </section>
      </main>

      <footer className="site-footer">
        <div className="footer-main section-wrap">
          <div className="footer-brand"><BrandMark /><p>{t.footerTagline}</p></div>
          <div className="footer-nav"><a href="#products">{t.products}</a><a href="#workflow">{t.howItWorks}</a><a href="#faq">{t.faq}</a></div>
          <div className="footer-status"><span className="footer-status-dot" />{t.privacy}</div>
        </div>
        <div className="footer-bottom section-wrap"><span>© {COPYRIGHT_YEAR} BookSlot</span><span>{t.footerNote}</span><a href="https://bookslot.me">bookslot.me ↗</a></div>
      </footer>
    </div>
  )
}

export default App
