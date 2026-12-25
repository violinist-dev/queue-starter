/* eslint no-unused-vars: "off" */
/* eslint @typescript-eslint/no-unused-vars: "error" */
import { Job } from './job'
import * as AWS from 'aws-sdk'
import * as util from 'util'
import * as sleep from 'await-sleep'
import Publisher from './publisher'
import { Runlog } from './RunLog'
import promisify from './promisify'

import * as crypto from 'crypto'

const clusterName = 'violinist-cluster'
// The ECS API rejects a runTask call where the serialized container overrides
// are longer than this, with "Container Overrides length must be at most 8192".
// AWS's own accounting can come out a bit stricter than what we compute here,
// so we trim a bit before the hard limit. Adjust this if that gap changes.
const overridesLengthSafetyMargin = 64
const overridesMaxLength = 8192 - overridesLengthSafetyMargin
// The env var we drop if that happens, to give the task a chance of starting.
const skipWhenTooLong = 'private_key'
const sleepWhilePolling = 5000
// 3 hours (180 mins) hours with the interval above.
const totalRetriesAllowed = (180 * (60 * 1000)) / sleepWhilePolling

const createLogGroup = (taskDefinition) => {
  return util.format('/ecs/%s', taskDefinition)
}

async function getAllLogEvents ({ logs, logGroupName, logStreamName, startTime = 0, startFromHead = true, pageLimit = 1000 }) {
  let nextToken
  const events = []
  const seen = new Set()
  let guard = 0

  while (true) {
    const res = await logs.getLogEvents({
      logGroupName,
      logStreamName,
      startTime,
      startFromHead,
      limit: pageLimit,
      nextToken
    }).promise()

    for (const e of res.events) {
      // We only want unique events, so we use a Set to track seen event IDs.
      // This prevents duplicates in the final events array.
      const hash = crypto.createHash('sha1')
      hash.update(e.message + e.timestamp)
      e.eventId = hash.digest('hex')
      if (!seen.has(e.eventId)) {
        seen.add(e.eventId)
        events.push(e)
      }
    }

    // If the forward token didn't change, there are no more pages.
    if (res.nextForwardToken === nextToken) {
      break
    };
    nextToken = res.nextForwardToken

    // Safety to avoid accidental infinite loops
    if (++guard > 50) {
      throw new Error('Pagination guard tripped')
    }
  }

  return events
}

const createOverrides = (environment, name) => {
  return {
    containerOverrides: [
      {
        environment,
        name
      }
    ]
  }
}

// The env vars, largest first, so a log reader can tell what filled up the overrides.
const createEnvLengths = (environment) => {
  return environment.map(item => {
    return {
      name: item.name,
      length: item.value.length
    }
  }).sort((a, b) => b.length - a.length)
}

const createEcsName = (data) => {
  // Should be named like this:
  // PHP version 7.1 => 71
  // PHP version 8.0 => 80
  // ...and so on.
  if (!data.php_version) {
    data.php_version = '7.2'
  }
  return data.php_version.replace('.', '')
}

const createEcsTaskDefinition = (data) => {
  // Should be named like this:
  // violinist-71-composer-1
  // Where 71 means version 7.1, and 1 means composer version 1.
  if (!data.composer_version) {
    data.composer_version = 1
  }
  return util.format('violinist-%s-composer-%s', createEcsName(data), data.composer_version)
}

const createCloudJob = (config, job: Job, gitRev) => {
  return async function runJob (callback) {
    const logData = job.data
    const data = job.data
    const name = createEcsName(data)
    const taskDefinition = createEcsTaskDefinition(data)
    logData.cloud = true
    logData.name = name
    logData.taskDefinition = taskDefinition
    var runLog = new Runlog(logData)
    runLog.log.info('Trying to start cloud job for ' + logData.slug)
    try {
      const awsconfig = {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        region: config.region,
        apiVersion: config.apiVersion
      }
      data.violinist_revision = gitRev
      // This log data property is not something we want as ENV. Also, it fails, since it is a boolean.
      delete data.cloud
      // And this also fails since it is a number.
      delete data.queueLength
      // This is also a number, but since we need it, let's convert it to a string.
      if (data.composer_version) {
        data.composer_version = data.composer_version.toString()
      }
      let env = Object.keys(data).map(key => {
        return {
          name: key,
          value: job.data[key] + ''
        }
      })
      env.push({
        name: 'violinist_hostname',
        // We use this to identify the runners are from the cloud.
        value: 'violinist-e2'
      })
      let overrides = createOverrides(env, name)
      // ECS rejects the runTask call if the serialized overrides exceed this,
      // so log the size (and the biggest keys) to make that debuggable.
      let overridesLength = JSON.stringify(overrides).length
      const envLengths = createEnvLengths(env)
      runLog.log.info({
        overridesLength,
        overridesMaxLength,
        envLengths
      }, util.format('Container overrides length was %d of the allowed %d. Largest env var was %s with a length of %d', overridesLength, overridesMaxLength, envLengths[0].name, envLengths[0].length))
      if (overridesLength > overridesMaxLength && env.some(item => item.name === skipWhenTooLong)) {
        // The private key is usually the largest env var by far, so dropping it
        // is the difference between a task that starts without a deploy key and
        // a task the ECS API refuses to start at all.
        env = env.filter(item => item.name !== skipWhenTooLong)
        overrides = createOverrides(env, name)
        const newOverridesLength = JSON.stringify(overrides).length
        runLog.log.warn({
          overridesLength,
          newOverridesLength,
          overridesMaxLength,
          envLengths: createEnvLengths(env)
        }, util.format('Container overrides length of %d exceeds the allowed %d, so skipping the %s env var. The length is now %d', overridesLength, overridesMaxLength, skipWhenTooLong, newOverridesLength))
        overridesLength = newOverridesLength
      }
      if (overridesLength > overridesMaxLength) {
        runLog.log.warn({
          overridesLength,
          overridesMaxLength,
          envLengths: createEnvLengths(env)
        }, util.format('Container overrides length of %d exceeds the allowed %d, so starting this task is expected to fail', overridesLength, overridesMaxLength))
      }
      const ecsClient = new AWS.ECS(awsconfig)
      const watchClient = new AWS.CloudWatchLogs(awsconfig)
      const startTime = Date.now()
      const taskData = await ecsClient.runTask({
        cluster: clusterName,
        count: 1,
        launchType: 'FARGATE',
        networkConfiguration: {
          awsvpcConfiguration: {
            assignPublicIp: 'ENABLED',
            subnets: [
              config.subnet
            ]
          }
        },
        overrides,
        taskDefinition: taskDefinition
      }).promise()
      if (!taskData.tasks.length) {
        throw new Error('No valid ARN found')
      }
      const task = taskData.tasks[0]
      const taskArn = task.taskArn
      // Now try to find it again. Until it's stopped, in fact.
      // @todo: Seems we should abstract this a bit, since we are using it twice now.
      let retriesFind = 0
      while (true) {
        retriesFind++
        const foundTask = await ecsClient.describeTasks({
          cluster: clusterName,
          tasks: [taskArn]
        }).promise()
        if (retriesFind > totalRetriesAllowed) {
          throw new Error('Timed out waiting for the job to stop the container. You can try to requeue the project or try again later')
        }
        if (foundTask.tasks && foundTask.tasks.length && foundTask.tasks[0].containers && foundTask.tasks[0].containers.length && foundTask.tasks[0].containers[0].lastStatus) {
          const status = foundTask.tasks[0].containers[0].lastStatus
          if (status === 'STOPPED') {
            break
          }
        }
        await sleep(sleepWhilePolling)
      }
      const arnParts = taskArn.split('/')
      let retries = 0
      let events = []
      while (true) {
        try {
          retries++
          events = await getAllLogEvents({
            logs: watchClient,
            logGroupName: createLogGroup(taskDefinition),
            logStreamName: util.format('ecs/%s/%s', name, arnParts[2])
          })
          // We require the first one to start with "[{" since thats the opening of the JSON stream.
          // But also, the last one should end with "}]"
          if (events.length && events[0].message.startsWith('[{') && events[events.length - 1].message.endsWith('}]')) {
            break
          }
        } catch (logErr) {

        }
        // We are allowed to wait for 3 hours. Thats a very long time, by the way...
        if (retries > totalRetriesAllowed) {
          throw new Error('Timed out waiting for the job to complete and have a log available. You can try to requeue the project or try again later')
        }
        await sleep(sleepWhilePolling)
      }
      runLog.log.info({ eventsLength: events.length }, 'Events length was: ' + events.length)
      const totalTime = Date.now() - startTime
      runLog.log.info({ containerTime: totalTime }, 'Total time was ' + totalTime)
      const stdout = events.map(event => {
        return event.message
      })
      const message = {
        stdout,
        stderr: ''
      }
      const updateData = {
        jobId: data.job_id,
        token: config.token,
        message,
        set_state: 'success'
      }
      const publisher = new Publisher(config)
      const statusData = await promisify(publisher.publish.bind(publisher, updateData))
      runLog.log.info('Job complete request code: ' + statusData.statusCode)
      callback()
    } catch (err) {
      runLog.log.error(err, 'There was an error running a cloud task')
      // Let's create an indication that this did not go so well, did it.
      const message = {
        stdout: [
          JSON.stringify([{
            message: 'There was an error completing the job task. The error message was: ' + err.message,
            type: 'message',
            timestamp: Math.floor(Date.now() / 1000)
          }])
        ],
        stderr: ''
      }
      const updateData = {
        jobId: data.job_id,
        token: config.token,
        message,
        // This field is actually not even used at the moment I think. That's too bad.
        set_state: 'failure'
      }
      try {
        const publisher = new Publisher(config)
        const statusData = await promisify(publisher.publish.bind(publisher, updateData))
        runLog.log.info('Job complete request code: ' + statusData.statusCode)
      } catch (publishErr) {
        // Make sure we do not reject here. That would make the queue emit an error
        // no one is listening for, which would crash the process, and with that lose
        // track of all of the other cloud jobs currently running.
        runLog.log.error(publishErr, 'There was an error reporting the failed cloud task')
      }
      // We do not care if things go ok, since things are queued so many times anyway.
      callback()
    }
  }
}

export { createCloudJob, createEcsTaskDefinition, createLogGroup }
