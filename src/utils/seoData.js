export const seoData = {
  '/': {
    title: 'Car Driving School in Bangalore | Lessons from 399 | Lane',
    description: "Learn to drive in Bengaluru with Lane, a govt-licensed driving school. 10-lesson course, dual-control cars, home pickup and licence help. Book online.",
    keywords: 'driving school, learn driving, driving lessons, driving instructor, get license, driving course',
    ogImage: '/LANE_LOGO.svg',
    canonical: 'https://inlane.in/',
    ogTitle: 'Car Driving School in Bangalore | Lessons from 399 | Lane'
  },
  '/about-us': {
    title: 'About Lane - Empowering Next Generation Drivers | Our Story',
    description: 'Learn about Lane\'s mission to create a world with zero road fatalities. Meet our passionate team revolutionizing driving education with innovative approaches.',
    keywords: 'about lane, driving school team, road safety, driving education, zero road fatalities',
    ogImage: '/LANE_LOGO.svg',
    canonical: 'https://inlane.in/about-us',
    ogTitle: 'About Lane - Empowering Next Generation Drivers | Our Story'
  },
  '/courses': {
    title: 'Driving Courses - Beginner to Advanced | Lane Driving School',
    description: 'Choose from our comprehensive driving courses: Beginner Course (10 hours), Practice Course (8 hours), Mini Courses (3-4 hours). Learn at your own pace.',
    keywords: 'driving courses, beginner driving, practice driving, mini courses, parking course, highway driving',
    ogImage: '/course/letgetyoudriving.svg',
    canonical: 'https://inlane.in/courses',
    ogTitle: 'Driving Courses - Beginner to Advanced | Lane Driving School'
  },
  '/faqs': {
    title: 'Frequently Asked Questions - Lane Driving School',
    description: 'Get answers to common questions about our driving courses, fees, scheduling, safety measures, and more. Everything you need to know about learning with Lane.',
    keywords: 'driving school FAQ, driving lessons questions, course fees, scheduling, safety measures',
    ogImage: '/LANE_LOGO.svg',
    canonical: 'https://inlane.in/faqs',
    ogTitle: 'Frequently Asked Questions - Lane Driving School'
  },
  '/blog': {
    title: 'Driving Tips & Road Safety Blog - Lane Driving School',
    description: 'Expert driving tips, road safety advice, and latest updates from Lane. Stay informed about driving techniques, traffic rules, and automotive insights.',
    keywords: 'driving tips, road safety, driving blog, traffic rules, automotive news',
    ogImage: '/LANE_LOGO.svg',
    canonical: 'https://inlane.in/blog',
    ogTitle: 'Driving Tips & Road Safety Blog - Lane Driving School'
  },
  '/buyer/faqs': {
    title: 'Car Buying FAQs - Lane',
    description: 'Answers to common questions about buying a car with Lane: inspections, pricing, financing, paperwork, and delivery.',
    keywords: 'car buying FAQ, used car questions, buy a car, car inspection, car financing',
    ogImage: '/LANE_LOGO.svg',
    canonical: 'https://inlane.in/buyer/faqs',
    ogTitle: 'Car Buying FAQs - Lane'
  }
}

export const getLocationSEO = (location) => ({
  title: `Driving School in ${location} | Car Driving Classes | Lane`,
  description: `Car driving classes in ${location} with home pickup, dual-control cars and patient instructors. 10-lesson course from 10,000. Book online with Lane.`,
  keywords: `driving school ${location}, driving lessons ${location}, learn driving ${location}, driving instructor ${location}`,
  ogImage: '/LANE_LOGO.svg',
  canonical: `https://inlane.in/driving-school-in/${location.toLowerCase().replace(/\s+/g, '-')}`,
  ogTitle: `Driving School in ${location} | Car Driving Classes | Lane`
})

export const getBlogSEO = (slug, title, description) => ({
  title: `${title} | Lane Driving Blog`,
  description: description || 'Expert driving tips and road safety advice from Lane Driving School.',
  keywords: 'driving tips, road safety, driving advice, lane blog',
  ogImage: '/LANE_LOGO.svg',
  canonical: `https://inlane.in/blog/${slug}`,
  ogTitle: `${title} | Lane Driving Blog`
})

export const getDefaultSEO = () => seoData['/']