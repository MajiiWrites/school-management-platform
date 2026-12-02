// Privacy Policy — approved by the owner 2026-12-02. The wording
// describes the service as actually built: data entered by schools,
// email via Brevo, SMS from the school's own phone, hosting on
// Vercel/Render/Neon, no tracking cookies, no analytics.
import { Link } from 'react-router-dom';
import { Brand } from '../components/Brand';
import DeveloperFooter from '../components/DeveloperFooter';
import { DEVELOPER } from '../config/developer';
import { usePageMeta } from '../lib/pageMeta';

export default function PrivacyPolicyPage() {
  usePageMeta(
    'Privacy policy — آسان تعلیم',
    'How Asaan Taleem collects, uses and protects school, student and parent data.',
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
          <h1 className="text-2xl font-bold text-slate-900">Privacy Policy</h1>
          <p className="mt-1 text-sm text-slate-500">Last updated: 2 December 2026</p>
          <p className="mt-4 text-sm leading-relaxed text-slate-600">
            Asaan Taleem (&ldquo;we&rdquo;, &ldquo;us&rdquo;) provides a school management app
            for attendance, fees, results, timetables, payroll and parent messages.
            This policy explains what data we collect, why, and what choices you have.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">1. Data we collect</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-slate-600">
            <li>
              Account data: the school&apos;s name, the admin&apos;s name and email address,
              password (stored in hashed form), and two-factor authentication settings.
            </li>
            <li>
              School data entered by the school: classes, students (names, parent names,
              phone numbers and email addresses), attendance, fees, exam results,
              timetables, homework and announcements.
            </li>
            <li>
              Technical data needed to run and secure the service, such as error logs.
              We do not collect data beyond what the service needs.
            </li>
          </ul>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">2. How we use your data</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-slate-600">
            <li>To run the service and sign you in, including verification emails.</li>
            <li>To show each school only its own data — one school can never see another school&apos;s records.</li>
            <li>To fix problems and improve the service.</li>
          </ul>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            We do not sell your data, and we never use student data for advertising.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">3. Email and SMS</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Verification and password emails are delivered through Brevo, our email
            provider. Absent alerts are sent from the school&apos;s own phone number
            using the companion Android app on the school&apos;s own device — messages
            are not routed through a third-party SMS gateway.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">4. Where your data is stored</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Your data is stored in a secure database and hosted by trusted providers
            (Vercel for the website, Render for the service, Neon for the database).
            Access is protected by sign-in, role checks and per-school isolation.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">5. Sharing your data</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            We share data only with the providers needed to run the service (hosting,
            database and email delivery), and only as much as they need. We do not
            share data with anyone else except when required by law.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">6. Cookies and analytics</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            The app sets no tracking cookies and currently runs no analytics. If that
            changes, this policy will be updated first.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">7. Children&apos;s privacy</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Student data is entered by schools, who are responsible for having the
            necessary permission from parents or guardians. Parents can ask their
            school to correct or remove their child&apos;s data.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">8. Your rights</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            School admins can view, edit and export their school&apos;s data inside the
            app at any time. To correct or delete a school&apos;s data, email us at the
            address below; deletion requests are confirmed by email once completed.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">9. Changes to this policy</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            If this policy changes, the new version will be posted here with a new
            &ldquo;last updated&rdquo; date. Continued use of the service means you
            accept the updated policy.
          </p>

          <h2 className="mt-6 text-lg font-semibold text-slate-900">10. Contact us</h2>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">
            Questions about this policy? Email us at{' '}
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
