import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import toast from 'react-hot-toast';
import { ArrowLeft, Building2, CreditCard, ShieldCheck, UserCog, Copy } from 'lucide-react';

import api, { apiError, toFieldErrors } from '@/api/client';
import { PageHeader } from '@/components/ui/page-header';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { AddressFields, LocaleFields, countryLocaleDefaults, checkContact, isIndiaCountry } from '@/components/company/form-utils';
import { useCountries, findCountry, taxIdWording } from '@/hooks/useLocations';
import { findPhoneCountry } from '@/lib/phoneCountries';
import { Input, Select, Textarea, Field } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { ErrorAlert } from '@/components/ui/alert';
import { Dialog } from '@/components/ui/dialog';
import { formatMoney, formatDate } from '@/utils/format';

const PASSWORD_RULES = z
  .string()
  .min(8, 'At least 8 characters')
  .max(128)
  .regex(/[a-z]/, 'Must contain a lowercase letter')
  .regex(/[A-Z]/, 'Must contain an uppercase letter')
  .regex(/[0-9]/, 'Must contain a number')
  .regex(/[^A-Za-z0-9]/, 'Must contain a symbol');

/** Mirrors the server's createCompanySchema (client-side first line of defence). */
const schema = z
  .object({
    businessName: z.string().trim().min(2, 'Business name is required').max(160),
    legalName: z.string().trim().max(200).optional().or(z.literal('')),
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9]{3,10}$/, '3-10 letters or numbers')
      .optional()
      .or(z.literal('')),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/, '3-60 lowercase characters, no spaces')
      .optional()
      .or(z.literal('')),

    businessType: z.enum(['RETAIL', 'WHOLESALE', 'BOTH']),
    email: z.string().trim().email('A valid email is required').optional().or(z.literal('')),
    phone: z.string().trim().max(20).optional().or(z.literal('')),
    website: z.string().trim().max(200).optional().or(z.literal('')),
    gstin: z.string().trim().toUpperCase().max(20).optional().or(z.literal('')),
    pan: z.string().trim().toUpperCase().max(12).optional().or(z.literal('')),

    line1: z.string().trim().max(160).optional().or(z.literal('')),
    line2: z.string().trim().max(160).optional().or(z.literal('')),
    city: z.string().trim().max(80).optional().or(z.literal('')),
    state: z.string().trim().max(80).optional().or(z.literal('')),
    country: z.string().trim().max(80).optional().or(z.literal('')),
    pincode: z.string().trim().max(12).optional().or(z.literal('')),

    currency: z.string().trim().max(8).optional().or(z.literal('')),
    currencySymbol: z.string().trim().max(6).optional().or(z.literal('')),
    timezone: z.string().trim().max(60).optional().or(z.literal('')),
    financialYearStartMonth: z.string().optional().or(z.literal('')),
    taxRegime: z.enum(['GST', 'VAT', 'SALES_TAX', 'NONE']).optional(),

    planId: z.string().optional().or(z.literal('')),
    purchaseModule: z.boolean(),
    startMode: z.enum(['TRIAL', 'PAID', 'CUSTOM']),
    trialDays: z.coerce.number().int().min(0, 'Cannot be negative').max(120, 'Max 120 days').optional(),
    billingCycle: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY', 'ONCE']).optional(),
    startDate: z.string().optional().or(z.literal('')),
    endDate: z.string().optional().or(z.literal('')),

    adminName: z.string().trim().min(2, 'Admin name is required').max(120),
    adminEmail: z.string().trim().email('A valid admin email is required'),
    adminPhone: z
      .string()
      .trim()
      .regex(/^[+0-9()\-\s]{6,20}$/, 'Enter a valid phone number')
      .optional()
      .or(z.literal('')),
    adminPassword: PASSWORD_RULES,
    adminTitle: z.string().trim().max(80).optional().or(z.literal('')),
  })
  .refine((v) => v.startMode !== 'CUSTOM' || (v.startDate && v.endDate), {
    message: 'Custom plans need both a start and end date',
    path: ['endDate'],
  })
  .superRefine((v, ctx) => checkContact(v, ctx, { phone: 'phone', gstin: 'gstin', pan: 'pan' }, isIndiaCountry(v.country)))
  .refine((v) => !v.startDate || !v.endDate || new Date(v.endDate) > new Date(v.startDate), {
    message: 'End date must be after the start date',
    path: ['endDate'],
  });

const DEFAULTS = {
  businessName: '',
  legalName: '',
  code: '',
  slug: '',
  businessType: 'BOTH',
  email: '',
  phone: '',
  website: '',
  gstin: '',
  pan: '',
  line1: '',
  line2: '',
  city: '',
  state: '',
  country: 'India',
  currency: '',
  currencySymbol: '',
  timezone: '',
  financialYearStartMonth: '',
  taxRegime: undefined,
  pincode: '',
  planId: '',
  purchaseModule: true,
  startMode: 'TRIAL',
  trialDays: 14,
  billingCycle: 'YEARLY',
  startDate: '',
  endDate: '',
  adminName: '',
  adminEmail: '',
  adminPhone: '',
  adminPassword: '',
  adminTitle: '',
};

function Section({ icon: Icon, title, description, children }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {Icon && <Icon className="h-4 w-4 text-brand-500" />}
          {title}
        </CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="grid gap-4 sm:grid-cols-2">{children}</CardContent>
    </Card>
  );
}

/** A fresh strong first password for every company (never a shared default). */
const strongPassword = () => {
  const pick = (set, n) =>
    Array.from(window.crypto.getRandomValues(new Uint32Array(n)), (x) => set[x % set.length]).join('');
  const chars = [
    ...pick('ABCDEFGHJKLMNPQRSTUVWXYZ', 2),
    ...pick('abcdefghijkmnpqrstuvwxyz', 4),
    ...pick('23456789', 3),
    ...pick('@#$%&*!', 1),
  ];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = window.crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
};

const ADMIN_FIELDS = {
  'admin.name': 'adminName',
  'admin.email': 'adminEmail',
  'admin.phone': 'adminPhone',
  'admin.password': 'adminPassword',
  'admin.title': 'adminTitle',
};
/** Server errors for fields the form shows inline; the rest go to the alert. */
const shownOnField = (f) => (ADMIN_FIELDS[f] || String(f).replace(/^body\./, '')) in DEFAULTS;

export default function CompanyCreate() {
  const navigate = useNavigate();
  const [serverErrors, setServerErrors] = useState([]); // [{field, message}]
  const [formError, setFormError] = useState('');
  const [created, setCreated] = useState(null); // { company, admin, plan }

  const { data: plansData } = useQuery({
    queryKey: ['platform', 'plans', 'options'],
    queryFn: async () => {
      const res = await api.get('/platform/plans', { params: { active: 'true', limit: 100 } });
      return res.data;
    },
  });
  const plans = plansData?.data || [];

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    getValues,
    setError,
    formState: { errors, isSubmitting },
  } = useForm({ resolver: zodResolver(schema), defaultValues: { ...DEFAULTS, adminPassword: strongPassword() } });

  const startMode = watch('startMode');

  // Currency, time zone, financial year and tax follow the chosen country.
  const { data: countries = [] } = useCountries();
  const country = findCountry(countries, watch('country'));
  const ids = { taxIdLabel: country?.tax?.taxIdLabel || 'GSTIN', ...taxIdWording(country) };
  const applyCountry = (next) => {
    const d = countryLocaleDefaults(next);
    if (!d) return;
    Object.entries(d).forEach(([k, v]) => setValue(k, v, { shouldDirty: true }));
  };

  // Opened from a demo request (?lead=<id>): fill in what the lead told us,
  // and link the new company back to the lead once it is created.
  const [searchParams] = useSearchParams();
  const leadId = searchParams.get('lead') || '';
  const queryClient = useQueryClient();
  const { data: lead } = useQuery({
    queryKey: ['platform', 'demo-request', leadId],
    queryFn: async () => (await api.get(`/platform/demo-requests/${leadId}`)).data.data,
    enabled: Boolean(leadId),
  });
  useEffect(() => {
    if (!lead) return;
    const fill = {
      businessName: lead.business,
      city: lead.city,
      phone: lead.mobile ? `${lead.countryCode || '+91'}${lead.mobile}` : '',
      email: lead.email,
      adminName: lead.name,
      adminPhone: lead.mobile ? `${lead.countryCode || '+91'}${lead.mobile}` : '',
      adminEmail: lead.email,
    };
    Object.entries(fill).forEach(([k, v]) => {
      if (v && !getValues(k)) setValue(k, v, { shouldDirty: true });
    });
  }, [lead?.id]);

  // The lead's phone country is the best guess for the company's country, which
  // decides currency, time zone and tax (GST slabs only apply to India).
  useEffect(() => {
    const iso = lead && findPhoneCountry(lead.countryCode || '+91')?.iso;
    const match = iso && countries.find((c) => c.code === iso);
    if (!match || findCountry(countries, getValues('country'))?.code === match.code) return;
    setValue('country', match.name, { shouldDirty: true });
    setValue('state', '', { shouldDirty: true });
    applyCountry(match);
  }, [lead?.id, countries.length]);

  useEffect(() => {
    if (country && !getValues('currency')) applyCountry(country);
  }, [country]);
  const selectedPlan = plans.find((p) => p.id === watch('planId'));
  // Modules start from the chosen plan; the platform may still switch them.
  useEffect(() => {
    if (selectedPlan) setValue('purchaseModule', selectedPlan.features?.purchase !== false);
  }, [selectedPlan?.id]);

  const mutation = useMutation({
    mutationFn: async (values) => {
      const address = {
        line1: values.line1,
        line2: values.line2,
        city: values.city,
        state: values.state,
        country: values.country,
        pincode: values.pincode,
      };
      const payload = {
        businessName: values.businessName,
        legalName: values.legalName,
        code: values.code,
        slug: values.slug,
        businessType: values.businessType,
        email: values.email,
        phone: values.phone,
        website: values.website,
        gstin: values.gstin,
        pan: values.pan,
        address,
        ...(values.currency ? { currency: values.currency, currencySymbol: values.currencySymbol || values.currency } : {}),
        ...(values.timezone ? { timezone: values.timezone } : {}),
        ...(values.financialYearStartMonth ? { financialYearStartMonth: Number(values.financialYearStartMonth) } : {}),
        ...(values.taxRegime ? { taxRegime: values.taxRegime } : {}),
        planId: values.planId,
        modules: { purchase: Boolean(values.purchaseModule) },
        startMode: values.startMode,
        trialDays: values.startMode === 'TRIAL' ? values.trialDays : undefined,
        billingCycle: values.startMode === 'TRIAL' ? undefined : values.billingCycle,
        startDate: values.startMode === 'CUSTOM' ? values.startDate : undefined,
        endDate: values.startMode === 'CUSTOM' ? values.endDate : undefined,
        admin: {
          name: values.adminName,
          email: values.adminEmail,
          phone: values.adminPhone,
          password: values.adminPassword,
          title: values.adminTitle,
        },
      };
      const res = await api.post('/platform/companies', payload);
      return res.data.data;
    },
    onSuccess: (data) => {
      toast.success(`${data.company.name} provisioned`);
      setCreated(data);
      if (leadId && data.company?.id) {
        api
          .patch(`/platform/demo-requests/${leadId}`, { convertedCompany: data.company.id })
          .then(() => queryClient.invalidateQueries({ queryKey: ['platform', 'demo-requests'] }))
          .catch(() => toast.error('Company created, but it could not be linked to the demo request'));
      }
    },
    onError: (err) => {
      const info = apiError(err);
      const fields = toFieldErrors(info.errors);
      setServerErrors(info.errors || []);
      setFormError(Object.keys(fields).length ? '' : info.message);
      Object.entries(fields).forEach(([f, msg]) => {
        if (shownOnField(f)) setError(ADMIN_FIELDS[f] || f.replace(/^body\./, ''), { type: 'server', message: msg });
      });
    },
  });

  const onSubmit = (values) => {
    setFormError('');
    setServerErrors([]);
    mutation.mutate(values);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Provision a new company"
        description="Creates the tenant, its settings, first administrator and subscription in one step"
        breadcrumbs={[{ label: 'Companies', to: '/platform/companies' }, { label: 'New company' }]}
        actions={
          <Link to="/platform/companies">
            <Button variant="outline">
              <ArrowLeft className="mr-2 h-4 w-4" />
              Back to list
            </Button>
          </Link>
        }
      />

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-6" noValidate>
        {(formError || serverErrors.length > 0) && (
          <ErrorAlert
            title="The company could not be created"
            message={formError}
            errors={serverErrors.filter((e) => !e.field || e.field === '_' || !shownOnField(e.field))}
            onClose={() => {
              setFormError('');
              setServerErrors([]);
            }}
          />
        )}

        <Section icon={Building2} title="Business details" description="Identity of the tenant account">
          <Field label="Business name" required error={errors.businessName?.message}>
            <Input {...register('businessName')} error={!!errors.businessName} placeholder="Acme Distributors Pvt Ltd" />
          </Field>
          <Field label="Legal name" error={errors.legalName?.message}>
            <Input {...register('legalName')} error={!!errors.legalName} placeholder="Acme Distributors Private Limited" />
          </Field>
          <Field
            label="Company code"
            error={errors.code?.message}
            hint="Leave blank to auto-generate from the business name"
          >
            <Input {...register('code')} error={!!errors.code} placeholder="ACME01" className="uppercase" />
          </Field>
          <Field label="URL slug" error={errors.slug?.message} hint="Used in emails and reports. Auto-generated when blank">
            <Input {...register('slug')} error={!!errors.slug} placeholder="acme-distributors" className="lowercase" />
          </Field>
          <Field label="Business type" required error={errors.businessType?.message}>
            <Select {...register('businessType')} error={!!errors.businessType}>
              <option value="BOTH">Retail + Wholesale</option>
              <option value="RETAIL">Retail</option>
              <option value="WHOLESALE">Wholesale</option>
            </Select>
          </Field>
          <Field label="Company email" error={errors.email?.message}>
            <Input type="email" {...register('email')} error={!!errors.email} placeholder="hello@acme.test" />
          </Field>
          <Field label="Company phone" error={errors.phone?.message}>
            <Input {...register('phone')} error={!!errors.phone} placeholder="+91 98765 43210" />
          </Field>
          <Field label="Website" error={errors.website?.message}>
            <Input {...register('website')} error={!!errors.website} placeholder="https://acme.test" />
          </Field>
          <Field label={ids.taxIdLabel} error={errors.gstin?.message}>
            <Input {...register('gstin')} error={!!errors.gstin} placeholder={ids.taxIdPlaceholder} className="uppercase" />
          </Field>
          <Field label={ids.secondIdLabel} error={errors.pan?.message}>
            <Input {...register('pan')} error={!!errors.pan} placeholder={ids.secondIdPlaceholder} className="uppercase" />
          </Field>
        </Section>

        <Section icon={Building2} title="Registered address" description="Billing and dispatch address">
          <AddressFields
            register={register}
            watch={watch}
            setValue={setValue}
            errors={errors}
            prefix=""
            onCountryChange={applyCountry}
          />
        </Section>

        <Section
          icon={Building2}
          title="Currency, time zone & tax"
          description="Filled from the country. Currency, financial year and tax regime lock once the company records its first transaction."
        >
          <LocaleFields register={register} watch={watch} setValue={setValue} errors={errors} country={country} showRegime />
          {country?.currency && watch('currency') && watch('currency') !== country.currency && (
            <p className="mt-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
              {country.name} uses {country.currency}, but the currency is {watch('currency')}. Check the country: tax rules
              (like India's GST slabs) follow the country, and it cannot change after the first transaction.
            </p>
          )}
        </Section>

        <Section icon={CreditCard} title="Plan & billing" description="How this tenant is provisioned">
          <Field label="Plan" error={errors.planId?.message}>
            <Select {...register('planId')} error={!!errors.planId}>
              <option value="">No plan yet (trial defaults apply)</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} · {formatMoney(p.price, p.currency)}/{String(p.billingCycle).toLowerCase()} · {p.maxUsers} users
                </option>
              ))}
            </Select>
          </Field>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 sm:col-span-2">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-primary" {...register('purchaseModule')} />
            <span>
              <span className="block text-sm font-medium">Purchase module</span>
              <span className="block text-xs text-muted-foreground">
                Purchase orders, goods receipts, supplier bills, supplier payments and purchase returns. Turn off for a
                sales-only company - they still get orders, invoices, collections and full inventory. The company admin
                cannot change this.
              </span>
            </span>
          </label>
          <Field label="Start mode" required error={errors.startMode?.message}>
            <Select {...register('startMode')} error={!!errors.startMode}>
              <option value="TRIAL">Free trial</option>
              <option value="PAID">Paid (starts today)</option>
              <option value="CUSTOM">Custom billing window</option>
            </Select>
          </Field>

          {startMode === 'TRIAL' && (
            <Field
              label="Trial length (days)"
              error={errors.trialDays?.message}
              hint={selectedPlan ? `Plan default: ${selectedPlan.trialDays} days` : '0-120 days'}
            >
              <Input type="number" min={0} max={120} {...register('trialDays')} error={!!errors.trialDays} />
            </Field>
          )}

          {startMode === 'PAID' && (
            <Field label="Billing cycle" required error={errors.billingCycle?.message}>
              <Select {...register('billingCycle')} error={!!errors.billingCycle}>
                <option value="MONTHLY">Monthly</option>
                <option value="QUARTERLY">Quarterly</option>
                <option value="YEARLY">Yearly</option>
                <option value="ONCE">One-time</option>
              </Select>
            </Field>
          )}

          {startMode === 'CUSTOM' && (
            <>
              <Field label="Start date" required error={errors.startDate?.message}>
                <Input type="date" {...register('startDate')} error={!!errors.startDate} />
              </Field>
              <Field label="End date" required error={errors.endDate?.message}>
                <Input type="date" min={watch('startDate') || undefined} {...register('endDate')} error={!!errors.endDate} />
              </Field>
            </>
          )}
        </Section>

        <Section icon={UserCog} title="First administrator" description="This account owns the new workspace">
          <Field label="Admin name" required error={errors.adminName?.message}>
            <Input {...register('adminName')} error={!!errors.adminName} placeholder="Priya Sharma" />
          </Field>
          <Field label="Admin email" required error={errors.adminEmail?.message} hint="Used to sign in to the workspace">
            <Input type="email" {...register('adminEmail')} error={!!errors.adminEmail} placeholder="priya@acme.test" />
          </Field>
          <Field label="Admin phone" error={errors.adminPhone?.message}>
            <Input {...register('adminPhone')} error={!!errors.adminPhone} placeholder="+91 98765 43211" />
          </Field>
          <Field label="Designation" error={errors.adminTitle?.message}>
            <Input {...register('adminTitle')} error={!!errors.adminTitle} placeholder="Sales Head" />
          </Field>
          <Field
            label="Initial password"
            required
            error={errors.adminPassword?.message}
            hint="A strong password is generated for each company - share it with the admin privately. They must change it at first login."
            className="sm:col-span-2"
          >
            <div className="flex gap-2">
              <Input {...register('adminPassword')} error={!!errors.adminPassword} autoComplete="new-password" className="font-mono" />
              <Button type="button" variant="outline" onClick={() => setValue('adminPassword', strongPassword(), { shouldValidate: true })}>
                New
              </Button>
            </div>
          </Field>
        </Section>

        <div className="flex items-center justify-end gap-3">
          <Link to="/platform/companies">
            <Button type="button" variant="outline">
              Cancel
            </Button>
          </Link>
          <Button type="submit" loading={mutation.isLoading || isSubmitting}>
            <ShieldCheck className="mr-2 h-4 w-4" />
            Provision company
          </Button>
        </div>
      </form>

      {/* Success summary */}
      <Dialog
        open={!!created}
        onClose={() => {
          const id = created?.company?.id;
          setCreated(null);
          if (id) navigate(`/platform/companies/${id}`);
        }}
        title="Company provisioned"
        description={`${created?.company?.name || ''} is ready. Share the credentials below with the administrator.`}
        size="md"
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                const id = created?.company?.id;
                setCreated(null);
                if (id) navigate(`/platform/companies/${id}`);
              }}
            >
              View 360°
            </Button>
            <Button
              onClick={() => {
                const id = created?.company?.id;
                setCreated(null);
                navigate('/platform/companies');
              }}
            >
              Back to companies
            </Button>
          </>
        }
      >
        {created && (
          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
              <dt className="text-muted-foreground">Code</dt>
              <dd className="flex items-center gap-2 font-medium">
                {created.company.code}
                <Badge tone="info">{created.company.status}</Badge>
              </dd>
              <dt className="text-muted-foreground">Slug</dt>
              <dd className="font-mono">{created.company.slug}</dd>
              <dt className="text-muted-foreground">Admin sign-in</dt>
              <dd className="font-medium">{created.admin?.email}</dd>
              <dt className="text-muted-foreground">Initial password</dt>
              <dd className="flex items-center gap-2 font-mono">
                {created.admin?.password}
                <button
                  type="button"
                  className="text-primary hover:underline focus-ring rounded"
                  onClick={() => {
                    navigator.clipboard?.writeText(created.admin?.password || '');
                    toast.success('Password copied');
                  }}
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
              </dd>
              <dt className="text-muted-foreground">Subscription ends</dt>
              <dd>{created.company.subscriptionEnd ? formatDate(created.company.subscriptionEnd) : '—'}</dd>
            </dl>
            <p className="rounded-md bg-warning/10 px-3 py-2 text-xs text-warning-foreground dark:text-warning">
              The administrator must change this password at first sign-in. It is shown only once.
            </p>
          </div>
        )}
      </Dialog>
    </div>
  );
}
