import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertCircle, Eye, EyeOff, Sprout, ShieldCheck } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import type { RegisterPayload } from '../api/auth';
import { authApi } from '../api/auth';
import { apiError } from '../api/client';
import { INDIAN_STATES } from '../lib/states';

export default function RegisterPage() {
  const { user, isAuthenticated, isLoading: authLoading, setAuth } = useAuth();
  const navigate = useNavigate();
  const [role, setRole] = useState<'FARMER' | 'BUYER'>('FARMER');
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    mobile: '',
    password: '',
    confirmPassword: '',
    district: '',
    state: '',
    village: '',
    companyName: '',
  });
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [isLoading, setIsLoading] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!authLoading && isAuthenticated && user) {
      const destination =
        user.role === 'FARMER'
          ? '/farmer-dashboard'
          : user.role === 'ADMIN'
            ? '/admin-dashboard'
            : '/buyer-dashboard';
      navigate(destination, { replace: true });
    }
  }, [authLoading, isAuthenticated, user, navigate]);

  const handleChange = (key: string, value: string) => {
    setFormData((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => ({ ...prev, [key]: '' }));
  };

  const validate = () => {
    const errs: Record<string, string> = {};
    if (!formData.name.trim()) errs.name = 'Name is required';
    if (!formData.email.trim().includes('@')) errs.email = 'Valid email is required';
    if (formData.password.length < 6) errs.password = 'Password must be at least 6 characters';
    if (formData.password !== formData.confirmPassword) errs.confirmPassword = 'Passwords do not match';
    if (!formData.district.trim()) errs.district = 'District is required';
    if (!formData.state) errs.state = 'State is required';
    return errs;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    const errs = validate();
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return;
    }

    submittingRef.current = true;
    setIsLoading(true);
    setError('');

    const payload: RegisterPayload = {
      name: formData.name.trim(),
      email: formData.email.trim(),
      mobile: formData.mobile.trim() || undefined,
      password: formData.password,
      role,
      district: formData.district.trim(),
      state: formData.state,
      ...(role === 'FARMER' ? { village: formData.village.trim() } : {}),
      ...(role === 'BUYER' ? { companyName: formData.companyName.trim() } : {}),
    };

    try {
      const { data } = await authApi.register(payload);
      setAuth(data.user, data.token);
      navigate(role === 'FARMER' ? '/farmer-dashboard' : '/buyer-dashboard', { replace: true });
    } catch (err: unknown) {
      const fallbackMsg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
        apiError(err, 'Registration failed.').message;
      setError(fallbackMsg);
    } finally {
      submittingRef.current = false;
      setIsLoading(false);
    }
  };

  const inputClass =
    'w-full h-11 px-3 rounded-lg bg-white border border-[#171717]/[0.12] text-sm text-[#171717] placeholder:text-[#737373] focus:outline-none focus:border-[#15803D] transition-colors duration-150';

  return (
    <div className="min-h-[calc(100vh-4rem)] flex items-center justify-center bg-[#F8F9F7] px-4 py-10">
      <div className="w-full max-w-[460px] bg-white rounded-2xl border border-[#171717]/[0.08] p-6 sm:p-7">
        <div className="flex flex-col items-center text-center mb-6">
          <div className="w-10 h-10 bg-[#15803D] rounded-xl flex items-center justify-center mb-3.5">
            <Sprout className="w-5 h-5 text-white" strokeWidth={1.75} />
          </div>
          <h1 className="text-xl font-semibold text-[#171717] tracking-[-0.01em]">Create Account</h1>
          <p className="text-xs text-[#525252] mt-1">Join KisanConnect as a verified Farmer or Buyer</p>
        </div>

        {/* Role toggle */}
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-[#F8F9F7] border border-[#171717]/[0.08] p-1 mb-5">
          {(['FARMER', 'BUYER'] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRole(r)}
              className={`h-9 rounded-md text-sm font-medium transition-colors duration-150 ${
                role === r
                  ? 'bg-[#15803D] text-white'
                  : 'text-[#525252] hover:text-[#171717]'
              }`}
            >
              {r === 'FARMER' ? 'Farmer' : 'Buyer'}
            </button>
          ))}
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 bg-[#FEF2F2] border border-[#DC2626]/20 text-[#B91C1C] text-sm rounded-lg px-3 py-2.5 mb-4"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" strokeWidth={1.5} />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
          <div>
            <label htmlFor="reg-name" className="block text-sm font-medium text-[#171717] mb-1">
              Full Name *
            </label>
            <input
              id="reg-name"
              type="text"
              autoComplete="name"
              value={formData.name}
              onChange={(e) => handleChange('name', e.target.value)}
              placeholder="Ramesh Patil"
              className={inputClass}
            />
            {fieldErrors.name && <p className="text-[#DC2626] text-xs mt-1">{fieldErrors.name}</p>}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="reg-email" className="block text-sm font-medium text-[#171717] mb-1">
                Email *
              </label>
              <input
                id="reg-email"
                type="email"
                inputMode="email"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                value={formData.email}
                onChange={(e) => handleChange('email', e.target.value)}
                placeholder="you@example.com"
                className={inputClass}
              />
              {fieldErrors.email && <p className="text-[#DC2626] text-xs mt-1">{fieldErrors.email}</p>}
            </div>

            <div>
              <label htmlFor="reg-mobile" className="block text-sm font-medium text-[#171717] mb-1">
                Mobile
              </label>
              <input
                id="reg-mobile"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                value={formData.mobile}
                onChange={(e) => handleChange('mobile', e.target.value)}
                placeholder="10-digit mobile"
                className={inputClass}
              />
            </div>
          </div>

          {role === 'BUYER' && (
            <div>
              <label htmlFor="reg-company" className="block text-sm font-medium text-[#171717] mb-1">
                Company Name
              </label>
              <input
                id="reg-company"
                type="text"
                autoComplete="organization"
                value={formData.companyName}
                onChange={(e) => handleChange('companyName', e.target.value)}
                placeholder="Optional business or firm name"
                className={inputClass}
              />
            </div>
          )}

          {role === 'FARMER' && (
            <div>
              <label htmlFor="reg-village" className="block text-sm font-medium text-[#171717] mb-1">
                Village
              </label>
              <input
                id="reg-village"
                type="text"
                value={formData.village}
                onChange={(e) => handleChange('village', e.target.value)}
                placeholder="Optional village or taluka"
                className={inputClass}
              />
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="reg-district" className="block text-sm font-medium text-[#171717] mb-1">
                District *
              </label>
              <input
                id="reg-district"
                type="text"
                value={formData.district}
                onChange={(e) => handleChange('district', e.target.value)}
                placeholder="Pune"
                className={inputClass}
              />
              {fieldErrors.district && <p className="text-[#DC2626] text-xs mt-1">{fieldErrors.district}</p>}
            </div>

            <div>
              <label htmlFor="reg-state" className="block text-sm font-medium text-[#171717] mb-1">
                State *
              </label>
              <select
                id="reg-state"
                value={formData.state}
                onChange={(e) => handleChange('state', e.target.value)}
                className={inputClass}
              >
                <option value="">Select...</option>
                {INDIAN_STATES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              {fieldErrors.state && <p className="text-[#DC2626] text-xs mt-1">{fieldErrors.state}</p>}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="reg-password" className="block text-sm font-medium text-[#171717] mb-1">
                Password *
              </label>
              <div className="relative">
                <input
                  id="reg-password"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={formData.password}
                  onChange={(e) => handleChange('password', e.target.value)}
                  placeholder="Min. 6 characters"
                  className={`${inputClass} pr-9`}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute inset-y-0 right-0 px-2.5 flex items-center text-[#737373] hover:text-[#171717]"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {fieldErrors.password && <p className="text-[#DC2626] text-xs mt-1">{fieldErrors.password}</p>}
            </div>

            <div>
              <label htmlFor="reg-confirm-password" className="block text-sm font-medium text-[#171717] mb-1">
                Confirm Password *
              </label>
              <input
                id="reg-confirm-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                value={formData.confirmPassword}
                onChange={(e) => handleChange('confirmPassword', e.target.value)}
                placeholder="Repeat password"
                className={inputClass}
              />
              {fieldErrors.confirmPassword && (
                <p className="text-[#DC2626] text-xs mt-1">{fieldErrors.confirmPassword}</p>
              )}
            </div>
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full h-11 rounded-lg bg-[#15803D] hover:bg-[#166534] text-white text-sm font-medium transition-colors duration-150 disabled:opacity-50 disabled:cursor-not-allowed mt-2"
          >
            {isLoading ? 'Creating account...' : 'Create Account'}
          </button>
        </form>

        <div className="mt-5 pt-4 border-t border-[#171717]/[0.06] flex flex-col items-center gap-2">
          <p className="text-sm text-center text-[#525252]">
            Already have an account?{' '}
            <Link to="/login" className="text-[#15803D] font-medium hover:underline">
              Sign in
            </Link>
          </p>
          <p className="text-[11px] text-[#737373] inline-flex items-center gap-1">
            <ShieldCheck className="w-3.5 h-3.5 text-[#15803D]" />
            Verified district routing · DPDP Act 2023 compliant
          </p>
        </div>
      </div>
    </div>
  );
}
