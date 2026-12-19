import React from "react";
import PageTemplate from "./PageTemplate";
import { Typography } from "@mui/material";
import { Link } from "react-router-dom";

const linkStyle = { color: "#1976d2", textDecoration: "underline" };

const RefundPolicy = () => {
  return (
    <PageTemplate title="Refund Policy">
      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        1. OVERVIEW <br></br>
        This policy outlines the terms under which refunds are issued for
        driving lesson packages and related services purchased through InLane.
        We aim to be fair to both our learners and our instructors, and we
        encourage You to read this before enrolling. This Refund Policy should
        be read together with our{" "}
        <Link to="/terms-and-conditions" style={linkStyle}>
          Terms and Conditions
        </Link>
        .
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        2. OPERATIONAL TIMELINES <br></br>
        To help learners understand the training process and set clear
        expectations, the following timelines and operational considerations
        apply:<br></br>
        <br></br>
        (a) Learner Licence (LL) Processing — The Learner Licence application
        process is administered by the relevant Regional Transport Office (RTO).
        While InLane assists learners with the application process, approval
        timelines are determined by the RTO and applicable government
        procedures. In most cases, learners should expect the Learner Licence
        process to take at least 5 working days and, in some instances, 10–15
        working days or longer depending on documentation verification,
        government procedures, public holidays and RTO workload.<br></br>
        <br></br>
        (b) Driving Class Scheduling — Once the Learner Licence has been
        approved, driving sessions will be scheduled based on instructor
        availability, location coverage and operational planning requirements.
        As instructor schedules are typically planned in advance, allocation of
        lesson slots may take up to 7 working days from the date of Learner
        Licence approval. InLane will make reasonable efforts to accommodate
        preferred timings wherever possible; however, scheduling remains subject
        to instructor availability and operational constraints.<br></br>
        <br></br>
        (c) Vehicle Maintenance and Instructor Availability — InLane's training
        vehicles are specially equipped for learner training, including
        dual-control pedal systems, and are regularly inspected and maintained
        to ensure safety and reliability. Occasionally, a vehicle may require
        repairs, servicing or safety inspections, which may take approximately
        2–3 working days. In such cases, InLane will endeavour to arrange an
        alternate instructor partner or training vehicle where reasonably
        possible to minimise disruption to scheduled lessons.<br></br>
        <br></br>
        (d) Traffic and Operational Delays — Driving instruction takes place in
        real-world traffic conditions. From time to time, instructor partners
        may experience delays due to traffic congestion, weather conditions,
        road closures, vehicle issues, accidents or other operational
        circumstances beyond their immediate control. Where practical, InLane
        will make reasonable efforts to compensate for any material loss of
        instructional time and ensure that learners receive the training hours
        included in their enrolled package.<br></br>
        <br></br>
        InLane remains committed to providing a high-quality learning experience
        and will take reasonable measures to minimise temporary operational
        disruptions and support learners throughout their training journey.
        InLane will endeavour to ensure that such disruptions do not materially
        impact the learner's overall training schedule and completion of the
        enrolled course.<br></br>
        <br></br>
        The timelines and operational considerations described in this section
        are indicative in nature and may vary based on operational, regulatory,
        safety or other circumstances beyond InLane's reasonable control. Such
        variations shall not, by themselves, constitute grounds for
        cancellation, refund or compensation unless otherwise expressly provided
        under this Policy.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        3. COOLING-OFF PERIOD <br></br>
        If You change Your mind after purchasing a package, You may request a
        full refund within 24 hours of payment, provided no lessons have been
        scheduled or conducted. Requests made after this window are subject to
        the conditions below.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        4. UNUSED LESSONS <br></br>
        Refunds for unused lessons are available under the following conditions:
        <br></br>
        (i) More than 80% of lessons unused: A refund will be issued for the
        unused portion, minus a processing fee of ₹2,500.<br></br>
        (ii) 80% or fewer lessons remaining: Refunds are not applicable for the
        remaining lessons, except in cases covered under Section 6 (Special
        Circumstances) and Section 7 (Force Majeure).<br></br>
        <br></br>
        Lesson credits are calculated based on the per-lesson rate of the
        package purchased.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        5. CANCELLATIONS &amp; RESCHEDULING <br></br>
        (i) Learner cancellations with 24+ hours' notice: The lesson is returned
        to Your account as a credit. No penalty applies.<br></br>
        (ii) Learner cancellations with less than 24 hours' notice: The lesson
        may be forfeited. InLane reserves the right to deduct it from Your
        remaining balance.<br></br>
        (iii) Instructor/InLane cancellations: The lesson will be rescheduled at
        no cost, or added back to Your account as a credit, at Your preference.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        6. SPECIAL CIRCUMSTANCES <br></br>A full or partial refund of unused
        lessons may be considered in the following situations, subject to
        documentation:<br></br>
        (i) Medical emergency or prolonged illness (medical certificate
        required)<br></br>
        (ii) Relocation outside the serviceable area<br></br>
        (iii) Death of an immediate family member<br></br>
        (iv) Suspension or prolonged delay in service on InLane's part<br></br>
        <br></br>
        Requests under this section must be submitted within 3 days of the
        triggering event.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        7. FORCE MAJEURE (NO-FAULT EVENTS) <br></br>
        Certain disruptions are beyond the control of either the learner or
        InLane. In such cases, no party shall be penalised, and affected lessons
        will be handled as described below.<br></br>
        <br></br>
        Events that qualify include, but are not limited to:<br></br>
        (i) Severe weather conditions: heavy rainfall, flooding, cyclones, or
        road waterlogging that makes driving unsafe or inaccessible<br></br>
        (ii) Natural disasters: earthquakes, landslides, or other acts of nature
        <br></br>
        (iii) Government-imposed restrictions: curfews, lockdowns, traffic
        prohibitions, or public safety orders<br></br>
        (iv) Widespread civil disruptions: bandhs, hartals, or large-scale
        protests affecting road access<br></br>
        (v) Infrastructure failures: major road closures, bridge collapses, or
        utility outages affecting the area<br></br>
        (vi) Epidemic or pandemic declarations: as notified by a competent
        government authority<br></br>
        (vii) Vehicle breakdown or accident enroute: provided it is reported
        promptly and is verifiable<br></br>
        <br></br>
        How affected lessons are handled:<br></br>
        (i) Lessons disrupted by a force majeure event will be credited back to
        the learner's account automatically or upon request, no documentation
        required for widely reported events.<br></br>
        (ii) If the learner or instructor-initiated cancellation due to such an
        event, no penalty or forfeiture will apply regardless of notice period.
        <br></br>
        (iii) InLane will make reasonable efforts to reschedule affected lessons
        within 10 days of the disruption resolving.<br></br>
        (iv) If a force majeure event persists for more than 15 consecutive
        days, the learner may request a pro-rated refund for the remaining
        disrupted lessons.<br></br>
        (v) InLane will communicate any service suspensions due to force majeure
        through email and App Notification as promptly as possible.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        8. NON-REFUNDABLE ITEMS <br></br>
        The following are not eligible for refunds:<br></br>
        (i) Administrative or registration fees<br></br>
        (ii) Lessons that have been completed<br></br>
        (iii) Test booking fees or third-party charges (e.g., RTO fees)<br></br>
        (iv) Discounted or promotional packages, unless specifically stated
        otherwise at the time of purchase
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        9. HOW TO REQUEST A REFUND <br></br>
        To initiate a refund, contact us through:<br></br>
        (i) Email:{" "}
        <a href="mailto:support@inlane.in" style={linkStyle}>
          support@inlane.in
        </a>
        <br></br>
        (ii) Phone: 073 169 1467<br></br>
        (iii) In-app support via the InLane platform<br></br>
        <br></br>
        Please include Your registered mobile number, order details, and reason
        for the request. We will acknowledge Your request within 3 business days
        and aim to resolve it within 5 business days. Approved refunds will be
        credited to the original payment method within 5 business days after
        approval, depending on Your bank or payment provider.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        10. DISPUTES <br></br>
        If You believe Your refund request has been handled incorrectly, You may
        escalate the matter by contacting{" "}
        <a href="mailto:support@inlane.in" style={linkStyle}>
          support@inlane.in
        </a>{" "}
        with the subject line "Refund Dispute". We will review and respond
        within 3 business days.
      </Typography>

      <Typography
        variant="body1"
        paragraph
        fontFamily="Bricolage Grotesque"
        fontSize={16}
      >
        11. POLICY UPDATES <br></br>
        InLane reserves the right to revise this policy at any time. Changes
        will be communicated via website, email and App notification, and will
        apply to purchases made after the revision date.
      </Typography>
    </PageTemplate>
  );
};

export default RefundPolicy;
