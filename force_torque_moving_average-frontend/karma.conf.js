// Karma configuration file, see link for more information
// https://karma-runner.github.io/1.0/config/configuration-file.html

// Use a system Chromium when CHROME_BIN is not set (e.g. inside the SDK dev container).
if (!process.env.CHROME_BIN) {
  const chromium = ['/usr/bin/chromium', '/usr/bin/chromium-browser'].find((path) => require('fs').existsSync(path));
  if (chromium) {
    process.env.CHROME_BIN = chromium;
  }
}

module.exports = function (config) {
  config.set({
    basePath: '',
    frameworks: ['jasmine', '@angular-devkit/build-angular'],
    plugins: [
      require('karma-jasmine'),
      require('karma-chrome-launcher'),
      require('karma-jasmine-html-reporter'),
      require('karma-coverage'),
      require('@angular-devkit/build-angular/plugins/karma')
    ],
    client: {
      jasmine: {
        failSpecWithNoExpectations: true,
      },
      clearContext: false // leave Jasmine Spec Runner output visible in browser
    },
    jasmineHtmlReporter: {
      suppressAll: true // removes the duplicated traces
    },
    coverageReporter: {
      dir: require('path').join(__dirname, './coverage'),
      subdir: '.',
      reporters: [
        {type: 'lcov'},
        {type: 'html'},
      ]
    },
    reporters: ['progress', 'coverage'],
    customLaunchers: {
      // Chrome's sandbox is unavailable in most containers.
      ChromeHeadlessNoSandbox: {
        base: 'ChromeHeadless',
        flags: ['--no-sandbox'],
      },
    },
    browsers: ['ChromeHeadlessNoSandbox'],
    codeCoverage: true,
    singleRun: true,
  });
};
