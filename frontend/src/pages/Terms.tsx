// Terms & Conditions — approved by the owner 2026-12-02. The wording
// describes the service as actually built and currently free.
import { Link } from 'react-router-dom';
import { Brand } from '../components/Brand';
import DeveloperFooter from '../components/DeveloperFooter';
import { DEVELOPER } from '../config/developer';
import { usePageMeta } from '../lib/pageMeta';

export default function TermsPage() {
  usePageMeta(
    'Terms & Conditions — آسان تعلیم',
    'The terms for using Asaan Taleem, the school management app.',
  );
  return (
    <div className="min-h-screen bg-slate-50 px-4 py-10">
      <div className="mx-auto max-w-3xl">
        <div className="mb-6 text-center">
          <Link to="/">
            <Brand mark />
          </Link>
        </div>
        <article className="rounded-xl border border-slate-200 bg-white px-6 py-8 shadow-sm sm:px-10">
          <h1 className="text-2xl font-bold text-slate-900">Terms &amp; Conditions</h1>
          <p className="mt-1 text-sm text-slate-500">Last updated: 2 December 2026</p>
          <p className="mt-4 text-sm leading-relaxed text-slate-600">
            These terms govern your use of Asaan Taleem (&ldquo;the service&rdquo;), a
            school management app for attendance, fees, results, timetables, payroll
            and parent messages. By creating an account or using the service, you
            agree to these terms.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">1. The service</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Asaan Taleem helps schools manage classes, students, attendance, fees,
            exams, timetables, staff and parent communication in one place. Features
            may change over time as the service improves.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">2. Accounts</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Each school account has an admin who is responsible for the account,
            including keeping the password safe, turning on two-factor authentication,
            and managing staff and clerk access. You are responsible for everything
            done under your account.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">3. Your responsibilities as a school</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-slate-600">
            <li>Enter accurate information, and keep it up to date.</li>
            <li>
              Only enter student and parent data you have the right and permission
              to share, and respect parents&apos; choices — parents who opt out of
              messages must not receive further messages.
            </li>
            <li>Send messages only to parents who gave the school their contact details.</li>
            <li>Follow the laws of Pakistan when using the service.</li>
          </ul>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">4. Acceptable use</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Do not use the service for anything unlawful, harmful or misleading, do
            not send spam, and do not try to access another school&apos;s data or
            disrupt the service. We may suspend accounts that break these terms.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">5. Availability</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            We run the service on a best-effort basis. It may occasionally be
            unavailable during maintenance or hosting outages, and the first visit
            after a quiet period may be slow while the server wakes up. Please keep
            your own copies of important records — the app lets you export your data.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">6. Price</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            The service is currently free to use. If paid plans are introduced, we
            will announce them before charging anything.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">7. Liability</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            To the extent permitted by law, we are not liable for indirect losses
            from using the service. The school remains responsible for its own
            records and for the messages it sends.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">8. Ending use</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            You may stop using the service at any time. To request deletion of your
            school&apos;s data, email us at the address below; deletion requests are
            confirmed by email once completed.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">9. Changes to these terms</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            If these terms change, the new version will be posted here with a new
            &ldquo;last updated&rdquo; date. Continued use of the service means you
            accept the updated terms.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">10. Governing law and contact</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            These terms are governed by the laws of Pakistan. Questions? Email us at{' '}
            <a
              className="font-medium text-brand-700 hover:underline"
              href={`mailto:${DEVELOPER.email}`}
            >
              {DEVELOPER.email}
            </a>
            .
          </p>
        </article>
        <DeveloperFooter />
      </div>
    </div>
  );
}
