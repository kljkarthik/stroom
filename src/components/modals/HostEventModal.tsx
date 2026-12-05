import React, { useRef, useState } from 'react';
import { StroomLogo } from '../common/StroomLogo';
import { api } from '../../services/api';
import { useDialogA11y } from '../../hooks/useDialogA11y';
import {
  X,
  Calendar,
  MapPin,
  Users,
  CheckCircle2,
  Sparkles,
  Trophy,
  Coffee,
  Gamepad2,
  Film,
  Mail,
  Phone,
  User,
  Loader2,
  AlertCircle
} from 'lucide-react';

interface HostEventModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const HostEventModal: React.FC<HostEventModalProps> = ({ isOpen, onClose }) => {
  const defaultDate = new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0];
  const [formData, setFormData] = useState({
    title: '',
    category: 'Sports & Turf League',
    city: 'Hyderabad',
    expectedAttendees: 30,
    preferredDate: defaultDate,
    startTime: '18:00',
    organizerName: '',
    email: '',
    phone: '',
    description: '',
  });

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogA11y(isOpen, dialogRef, () => {
    setIsSuccess(false);
    setErrorMessage(null);
    onClose();
  });

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      const desc = formData.description.trim();
      const shortSummary =
        desc.length >= 12
          ? desc.slice(0, 180)
          : `${formData.category} community session in ${formData.city} hosted by ${formData.organizerName.trim()}`;
      const detailedSummary =
        desc.length >= 20
          ? desc
          : `${formData.title.trim()} (${formData.category}) proposed in ${formData.city} for ~${Number(formData.expectedAttendees) || 30} attendees.`;

      const res = await api.submitEventProposal({
        organizer_name: formData.organizerName.trim(),
        organizer_email: formData.email.trim(),
        organizer_phone: formData.phone.trim(),
        title: formData.title.trim(),
        category: formData.category,
        short_description: shortSummary,
        detailed_description: detailedSummary,
        format: 'In-Person Meetup',
        city: formData.city,
        proposed_date: formData.preferredDate || defaultDate,
        start_time: formData.startTime || '18:00',
        expected_capacity: Number(formData.expectedAttendees) || 30,
      });

      if (res && (res.submissionId || res.success)) {
        setIsSuccess(true);
      } else {
        setErrorMessage((res as any)?.error || 'Failed to submit event proposal.');
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Submission error. Please retry.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReset = () => {
    setIsSuccess(false);
    setErrorMessage(null);
    onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="host-event-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stroom-black/80 backdrop-blur-sm animate-fade-in"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="relative w-full max-w-2xl bg-stroom-ivory rounded-3xl border border-stroom-orange/20 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col"
      >
        {/* Header Ribbon */}
        <div className="bg-gradient-to-r from-stroom-black via-stroom-charcoal to-stroom-black p-6 text-white relative shrink-0">
          <button
            type="button"
            aria-label="Close Host Event modal"
            onClick={handleReset}
            className="absolute top-5 right-5 w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white/80 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3 pr-10">
            <StroomLogo variant="light" size="sm" showSubtitle={false} />
            <div className="h-5 w-px bg-white/20" />
            <span className="text-[11px] sm:text-xs font-bold uppercase tracking-wider text-stroom-orange">
              Community Host Incubator
            </span>
          </div>
          <h2 id="host-event-modal-title" className="text-xl font-extrabold mt-3 text-white pr-8">
            Host an Event with STROOM
          </h2>
          <p className="text-xs text-stroom-cream/80 mt-1">
            Have a brilliant idea for a cricket draft, gaming night, or rooftop social? STROOM provides the verified community, ticketing passes, and venue support.
          </p>
        </div>

        {/* Modal Body */}
        <div className="p-6 overflow-y-auto">
          {errorMessage && (
            <div className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {!isSuccess ? (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="host-modal-title" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                  Event Title / Concept
                </label>
                <input
                  id="host-modal-title"
                  type="text"
                  required
                  placeholder="e.g. Hyderabad Gachibowli Box Cricket & Biryani Mixer"
                  value={formData.title}
                  onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                  className="w-full px-4 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="host-modal-category" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    Category
                  </label>
                  <select
                    id="host-modal-category"
                    value={formData.category}
                    onChange={(e) => setFormData({ ...formData, category: e.target.value })}
                    className="w-full px-3 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                  >
                    <option value="Sports & Turf League">Sports & Turf League</option>
                    <option value="Board Games & Gaming">Board Games & Gaming</option>
                    <option value="Cafe Meetup">Cafe Meetup</option>
                    <option value="Movie Screening">Movie Screening</option>
                    <option value="Outdoor & Trekking">Outdoor & Trekking</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="host-modal-city" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    City Hub
                  </label>
                  <select
                    id="host-modal-city"
                    value={formData.city}
                    onChange={(e) => setFormData({ ...formData, city: e.target.value })}
                    className="w-full px-3 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                  >
                    <option value="Hyderabad">Hyderabad</option>
                    <option value="Pune">Pune</option>
                    <option value="Bangalore">Bangalore</option>
                    <option value="Mumbai">Mumbai</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="host-modal-attendees" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    Expected Attendees
                  </label>
                  <input
                    id="host-modal-attendees"
                    type="number"
                    min={10}
                    max={500}
                    value={formData.expectedAttendees}
                    onChange={(e) => setFormData({ ...formData, expectedAttendees: Number(e.target.value) })}
                    className="w-full px-3 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="host-modal-date" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    Preferred Date
                  </label>
                  <input
                    id="host-modal-date"
                    type="date"
                    required
                    value={formData.preferredDate}
                    onChange={(e) => setFormData({ ...formData, preferredDate: e.target.value })}
                    className="w-full px-3 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="host-modal-time" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    Preferred Start Time
                  </label>
                  <input
                    id="host-modal-time"
                    type="time"
                    required
                    value={formData.startTime}
                    onChange={(e) => setFormData({ ...formData, startTime: e.target.value })}
                    className="w-full px-3 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="host-modal-organizer" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    Your Name
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-stroom-orange absolute left-3 top-3.5" />
                    <input
                      id="host-modal-organizer"
                      type="text"
                      required
                      placeholder="Organizer Name"
                      value={formData.organizerName}
                      onChange={(e) => setFormData({ ...formData, organizerName: e.target.value })}
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="host-modal-email" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    Email Address
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-stroom-orange absolute left-3 top-3.5" />
                    <input
                      id="host-modal-email"
                      type="email"
                      required
                      placeholder="you@email.com"
                      value={formData.email}
                      onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="host-modal-phone" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                    WhatsApp Phone
                  </label>
                  <div className="relative">
                    <Phone className="w-4 h-4 text-stroom-orange absolute left-3 top-3.5" />
                    <input
                      id="host-modal-phone"
                      type="tel"
                      required
                      placeholder="+91 98765 00000"
                      value={formData.phone}
                      onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                      className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-semibold outline-none"
                    />
                  </div>
                </div>
              </div>

              <div>
                <label htmlFor="host-modal-desc" className="block text-xs font-bold text-stroom-charcoal uppercase tracking-wider mb-1">
                  Event Format, Rules & Icebreaker Ideas
                </label>
                <textarea
                  id="host-modal-desc"
                  rows={3}
                  placeholder="Describe your meetup idea, how you plan to engage strangers, and any special equipment or venue needs..."
                  value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  className="w-full p-3 rounded-xl bg-white border border-stroom-borderLight focus:border-stroom-orange text-sm font-medium outline-none resize-none"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-stroom-orange to-stroom-deep text-white font-extrabold text-sm shadow-brand hover:brightness-105 active:scale-[0.99] transition-all flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Submitting Event Application...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    <span>Submit Event Proposal for Verification</span>
                  </>
                )}
              </button>
            </form>
          ) : (
            <div className="text-center py-6 space-y-4 animate-fade-in">
              <div className="w-16 h-16 mx-auto rounded-full bg-emerald-100 border border-emerald-300 flex items-center justify-center text-emerald-600">
                <CheckCircle2 className="w-9 h-9" />
              </div>
              <h4 className="text-xl font-extrabold text-stroom-black">Event Proposal Submitted!</h4>
              <p className="text-xs sm:text-sm text-stroom-charcoal/80 max-w-md mx-auto leading-relaxed">
                Awesome, <strong>{formData.organizerName}</strong>! Your event pitch <strong>"{formData.title}"</strong> has been logged into the STROOM Event Curator Queue for <strong>{formData.city}</strong>. Our city host team will connect with you on WhatsApp within 24 hours.
              </p>
              <div className="pt-2">
                <button
                  onClick={handleReset}
                  className="px-8 py-3 rounded-xl bg-stroom-orange text-white font-black text-xs shadow-brand hover:brightness-105 transition-all"
                >
                  Close & Explore Events
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
